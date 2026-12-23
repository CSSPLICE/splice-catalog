import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import mysql from 'mysql2/promise';
import { DataSource } from 'typeorm';
import { AppDataSource } from '../src/db/data-source.ts';
import { CatalogController } from '../src/controllers/CatalogController.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { ValidationResults } from '../src/db/entities/ValidationResults.ts';
import { ItemClassification } from '../src/db/entities/ItemClassification.ts';
import { OntologyClasses } from '../src/db/entities/OntologyClass.ts';
import { slc_tools_catalog } from '../src/db/entities/SLCToolsCatalog.ts';
import { dataset_catalog } from '../src/db/entities/DatasetCatalog.ts';
import { UsageEvent } from '../src/db/entities/UsageEvent.ts';
import { HistoricalUsage } from '../src/db/entities/HistoricalUsage.ts';
import { meilisearchService } from '../src/services/MeilisearchService.ts';
import { bundleRelationships } from '../src/services/BundleRelationshipService.ts';

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const ack = 'DELETE SLC ITEM CATALOG';
// Deliberately different numeric and primary-key orders: [42, 43, 41].
const fixture = (id) => ({
  id,
  persistentID: `urn:slc:${{ 41: 'z', 42: 'a', 43: 'm' }[id] || id}`,
  title: `Exercise ${id}`,
  catalog_type: 'SLCItemCatalog',
  platform_name: 'Fixture',
});
const response = () => ({
  statusCode: 200,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    return { status: this.statusCode, body };
  },
});

test(
  'SLC bulk deletion: independent MySQL writers, acknowledgement and lock lifecycle',
  {
    skip: process.env.CATALOG_DELETE_TEST_MYSQL !== 'disposable' ? 'Requires disposable localhost MySQL' : false,
    timeout: 120000,
  },
  async (t) => {
    const port = Number(process.env.CATALOG_DELETE_TEST_MYSQL_PORT);
    assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535 && port !== 3306);
    const schema = 'splice_slc_bulk_' + randomBytes(8).toString('hex');
    const config = {
      host: '127.0.0.1',
      port,
      user: 'root',
      password: process.env.CATALOG_DELETE_TEST_MYSQL_PASSWORD || 'phase2a-disposable-only',
    };
    const original = Object.fromEntries(
      ['transaction', 'getRepository', 'createQueryRunner', 'initialize'].map((key) => [key, AppDataSource[key]]),
    );
    const originalManagerRepo = AppDataSource.manager.getRepository;
    const originalRelationshipTransaction = bundleRelationships.transaction;
    const searchOriginal = new Map();
    let admin, db, controller, hooks, searchCalls, transactions;
    const req = (body, owner = 'fixture-admin') => ({ body, oidc: { user: { sub: owner } } });
    const preview = async (ids = [41, 42], scope = 'selected', criteria) => {
      const result = await controller.previewBulkDeletion(
        req({ scope, ...(scope === 'selected' ? { ids } : {}), ...(criteria ? { criteria } : {}) }),
        response(),
      );
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body;
    };
    const execute = (plan, acknowledgement, owner) =>
      controller.executeBulkDeletion(
        req({ confirmationToken: plan.confirmationToken, ...(acknowledgement ? { acknowledgement } : {}) }, owner),
        response(),
      );
    const ids = async () =>
      (await db.getRepository(slc_item_catalog).find({ order: { id: 'ASC' } })).map((row) => row.id);
    async function waiting(id) {
      const [rows] = await admin.query(
        'SELECT w.REQUESTING_THREAD_ID FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID = w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_ID = ?',
        [id],
      );
      return rows.length > 0;
    }
    async function until(predicate) {
      for (let i = 0; i < 150; i++) {
        if (await predicate()) return;
        await delay(20);
      }
      assert.fail('Expected independent connection to reach the lock barrier');
    }
    async function reset() {
      hooks = {};
      searchCalls = [];
      transactions = 0;
      controller = new CatalogController();
      await db.query('DELETE FROM slc_bulk_delete_blocker');
      await db.query('DELETE FROM validation_results');
      await db.query('DELETE FROM item_classification');
      await db.query('DELETE FROM slc_item_catalog');
      await db.getRepository(slc_item_catalog).save([41, 42, 43].map(fixture), { listeners: false });
    }
    try {
      admin = await mysql.createConnection(config);
      await admin.query(`CREATE DATABASE \`${schema}\``);
      db = new DataSource({
        type: 'mysql',
        host: config.host,
        port,
        username: config.user,
        password: config.password,
        database: schema,
        entities: AppDataSource.options.entities,
        synchronize: true,
        logging: false,
      });
      await db.initialize();
      await db.query(
        'CREATE TABLE slc_bulk_delete_blocker (id INT PRIMARY KEY, item VARCHAR(255), FOREIGN KEY (item) REFERENCES slc_item_catalog(persistentID)) ENGINE=InnoDB',
      );
      AppDataSource.initialize = AppDataSource.createQueryRunner = () => {
        throw Error('Real application database access forbidden');
      };
      AppDataSource.getRepository = (model) => db.getRepository(model);
      AppDataSource.manager.getRepository = (model) => db.getRepository(model);
      AppDataSource.transaction = (isolationOrWork, callback) => {
        transactions++;
        const work = callback || isolationOrWork;
        const run = async (manager) => {
          const [{ id }] = await manager.query('SELECT CONNECTION_ID() AS id');
          await hooks.started?.(id, manager);
          const getRepository = manager.getRepository.bind(manager);
          try {
            return await work(
              new Proxy(manager, {
                get(target, key) {
                  if (key !== 'getRepository') return Reflect.get(target, key);
                  return (model) => {
                    const repo = getRepository(model);
                    if (model !== slc_item_catalog) return repo;
                    return new Proxy(repo, {
                      get(target, key) {
                        if (key === 'count')
                          return async (...args) => {
                            const n = await repo.count(...args);
                            await hooks.count?.(n);
                            return n;
                          };
                        if (key === 'createQueryBuilder')
                          return (...args) => {
                            const builder = repo.createQueryBuilder(...args),
                              getMany = builder.getMany.bind(builder);
                            builder.getMany = async () => {
                              const rows = await getMany();
                              await hooks.locked?.(rows, manager, builder);
                              return rows;
                            };
                            return builder;
                          };
                        const value = Reflect.get(target, key);
                        return typeof value === 'function' ? value.bind(target) : value;
                      },
                    });
                  };
                },
              }),
            );
          } finally {
            if (hooks.shortTimeout) await manager.query('SET SESSION innodb_lock_wait_timeout = 50');
          }
        };
        return typeof isolationOrWork === 'string' ? db.transaction(isolationOrWork, run) : db.transaction(run);
      };
      // Drive the existing InnoDB race fixtures directly. The Bundle suite exercises the named lock end to end.
      bundleRelationships.transaction = (work) => AppDataSource.transaction(work);
      for (const method of ['deleteDocument', 'deleteDocuments', 'deleteItem']) {
        searchOriginal.set(method, meilisearchService[method]);
        meilisearchService[method] = async (value) => {
          searchCalls.push({ method, ids: Array.isArray(value) ? [...value] : [value] });
          await hooks.search?.();
          return { taskUid: 1 };
        };
      }
      await db.getRepository(slc_tools_catalog).save({
        id: 41,
        catalog_type: 'SLCToolsCatalog',
        platform_name: 'Protected tool',
        url: 'https://fixture.test/tool',
      });
      await db.getRepository(dataset_catalog).save({ id: 41, title: 'Protected dataset' });
      await db.getRepository(UsageEvent).save({
        itemPersistentID: fixture(41).persistentID,
        itemTitle: 'Historical',
        eventType: 'ENTRY_CLICK',
        catalogType: 'SLC_ITEM',
      });
      await db.getRepository(HistoricalUsage).save({
        catalogType: 'SLC_ITEM',
        legacyCatalogId: 41,
        itemPersistentID: fixture(41).persistentID,
        itemTitle: 'History',
        viewCount: 10,
        source: 'fixture',
      });
      await t.test(
        'uncommitted deletion of unselected records cannot bypass full-catalog acknowledgement',
        async () => {
          await reset();
          const plan = await preview();
          assert.equal(plan.requiredAcknowledgement, null);
          const writer = db.createQueryRunner();
          await writer.connect();
          await writer.startTransaction();
          const started = deferred(),
            release = deferred();
          let counted = false,
            pending;
          hooks.started = (id) => started.resolve(id);
          hooks.count = async () => {
            counted = true;
            await release.promise;
          };
          try {
            await writer.manager.getRepository(slc_item_catalog).delete({ id: 43 });
            pending = execute(plan);
            const id = await started.promise;
            await until(async () => counted || (await waiting(id)));
            await writer.commitTransaction();
            release.resolve();
            const result = await pending;
            console.log(
              'coverage-race outcome',
              JSON.stringify({ status: result.status, remaining: await ids(), searchCalls }),
            );
            assert.equal(result.status, 409, 'the now-whole-catalog selection requires a new acknowledged preview');
            assert.deepEqual(await ids(), [41, 42]);
            assert.deepEqual(searchCalls, []);
          } finally {
            release.resolve();
            if (writer.isTransactionActive) await writer.rollbackTransaction();
            await writer.release();
            if (pending) await pending;
          }
        },
      );
      function pause({ rollback = false } = {}) {
        let first = true;
        const acquired = deferred(),
          release = deferred(),
          started = deferred();
        hooks.started = (id) => started.resolve(id);
        hooks.count = () => assert.fail('Coverage must not use a snapshot count');
        hooks.locked = async (rows, manager, builder) => {
          acquired.resolve();
          if (first)
            assert.deepEqual(
              rows.map((row) => row.id),
              [42, 43, 41],
            );
          first = false;
          assert.deepEqual(
            Object.keys(rows[0])
              .filter((key) => rows[0][key] !== undefined)
              .sort(),
            ['id', 'persistentID'],
          );
          assert.match(builder.getQuery(), /USE INDEX \(PRIMARY\).*ORDER BY .*persistentID.*ASC.*FOR UPDATE/);
          await release.promise;
          if (rollback) throw Error('Fixture rollback with catalog locked');
        };
        return { acquired, release, started };
      }
      for (const operation of ['delete', 'edit', 'insert', 'rollback']) {
        await t.test(`${operation} waits behind the catalog scan; commit/rollback releases every lock`, async () => {
          await reset();
          const plan = await preview([41]);
          const gate = pause({ rollback: operation === 'rollback' });
          const pending = execute(plan);
          const writer = db.createQueryRunner();
          await writer.connect();
          const [{ id }] = await writer.query('SELECT CONNECTION_ID() AS id');
          let write;
          try {
            await gate.acquired.promise;
            const repo = writer.manager.getRepository(slc_item_catalog);
            write =
              operation === 'insert'
                ? repo.insert(fixture(44))
                : operation === 'edit'
                  ? repo.update({ id: 43 }, { title: 'Concurrent edit' })
                  : repo.delete({ id: 43 });
            await until(() => waiting(id));
            gate.release.resolve();
            assert.equal((await pending).status, operation === 'rollback' ? 500 : 200);
            await write;
            assert.deepEqual(
              await ids(),
              operation === 'insert'
                ? [42, 43, 44]
                : operation === 'edit'
                  ? [42, 43]
                  : operation === 'rollback'
                    ? [41, 42]
                    : [42],
            );
            if (operation === 'rollback') assert.deepEqual(searchCalls, []);
          } finally {
            gate.release.resolve();
            await pending;
            if (write) await write;
            await writer.release();
          }
        });
      }
      for (const selections of [
        [
          [41, 42],
          [42, 43],
        ],
        [[41], [42]],
        [[41, 42], [43]],
      ]) {
        await t.test(
          `independent administrators ${JSON.stringify(selections)} serialize without scope expansion`,
          async () => {
            await reset();
            const first = await preview(selections[0]);
            const second = await controller.previewBulkDeletion(
              req({ scope: 'selected', ids: selections[1] }, 'second-admin'),
              response(),
            );
            assert.equal(second.status, 200);
            const gate = pause();
            const a = execute(first);
            await gate.acquired.promise;
            const secondStarted = deferred();
            hooks.started = (id) => secondStarted.resolve(id);
            const b = execute(second.body, undefined, 'second-admin');
            const secondStartedId = await secondStarted.promise;
            try {
              await until(() => waiting(secondStartedId));
            } finally {
              gate.release.resolve();
            }
            assert.equal((await a).status, 200);
            assert.equal((await b).status, selections[0].length === 1 ? 200 : 409);
            assert.deepEqual(await ids(), [43]);
          },
        );
      }
      for (const change of ['missing', 'edited']) {
        await t.test(`${change} confirmed records abort atomically and consume the token`, async () => {
          await reset();
          const plan = await preview();
          const writer = db.createQueryRunner();
          await writer.connect();
          try {
            const repo = writer.manager.getRepository(slc_item_catalog);
            if (change === 'missing') await repo.delete({ id: 42 });
            else await repo.update({ id: 42 }, { title: 'Changed' });
          } finally {
            await writer.release();
          }
          const before = await db.getRepository(slc_item_catalog).find({ order: { id: 'ASC' } });
          assert.equal((await execute(plan)).status, 409);
          assert.equal((await execute(plan)).status, 409);
          assert.deepEqual(await db.getRepository(slc_item_catalog).find({ order: { id: 'ASC' } }), before);
          assert.deepEqual(searchCalls, []);
        });
      }
      await t.test('an edit committed while acquisition waits is seen by the current fingerprint check', async () => {
        await reset();
        const plan = await preview();
        const writer = db.createQueryRunner();
        await writer.connect();
        await writer.startTransaction();
        const started = deferred();
        hooks.started = (id) => started.resolve(id);
        let pending;
        try {
          await writer.manager.getRepository(slc_item_catalog).update({ id: 42 }, { title: 'Edited before lock' });
          pending = execute(plan);
          const connection = await started.promise;
          await until(() => waiting(connection));
          await writer.commitTransaction();
          assert.equal((await pending).status, 409);
          assert.deepEqual(await ids(), [41, 42, 43]);
          assert.deepEqual(searchCalls, []);
        } finally {
          if (writer.isTransactionActive) await writer.rollbackTransaction();
          await writer.release();
          if (pending) await pending;
        }
      });
      for (const scope of ['selected', 'matching', 'catalog']) {
        await t.test(`${scope} acknowledgement deletes only frozen identities after an insertion`, async () => {
          await reset();
          const plan = await preview([41, 42, 43], scope, scope === 'matching' ? { tools: 'Fixture' } : undefined);
          assert.equal(plan.requiredAcknowledgement, ack);
          assert.equal((await execute(plan)).status, 400);
          await db.getRepository(slc_item_catalog).save(fixture(44), { listeners: false });
          const result = await execute(plan, ack);
          assert.equal(result.status, 200);
          assert.deepEqual(result.body.ids, [41, 42, 43]);
          assert.deepEqual(await ids(), [44]);
          assert.equal((await execute(plan, ack)).status, 409);
        });
      }
      await t.test('expiry after acquisition fails closed and releases locks without search cleanup', async () => {
        await reset();
        const plan = await preview([41]);
        const realNow = Date.now;
        hooks.locked = () => {
          Date.now = () => realNow() + 300001;
        };
        try {
          assert.equal((await execute(plan)).status, 409);
        } finally {
          Date.now = realNow;
        }
        assert.deepEqual(await ids(), [41, 42, 43]);
        assert.deepEqual(searchCalls, []);
        assert.equal((await execute(plan)).status, 409);
        await db.getRepository(slc_item_catalog).update({ id: 43 }, { title: 'Locks released' });
      });
      await t.test('real timeout rolls back acquired locks and never replays the consumed mutation', async () => {
        await reset();
        const plan = await preview();
        const writer = db.createQueryRunner();
        await writer.connect();
        await writer.startTransaction();
        hooks.shortTimeout = true;
        hooks.started = async (id, manager) => manager.query('SET SESSION innodb_lock_wait_timeout = 1');
        try {
          await writer.manager
            .getRepository(slc_item_catalog)
            .findOne({ where: { id: 41 }, lock: { mode: 'pessimistic_write' } });
          const result = await execute(plan);
          assert.equal(result.status, 409);
          assert.match(result.body.message, /lock conflict/);
          assert.equal((await execute(plan)).status, 409);
          assert.equal(transactions, 1);
          assert.deepEqual(searchCalls, []);
          await db.getRepository(slc_item_catalog).update({ id: 42 }, { title: 'Rollback released early locks' });
        } finally {
          await writer.rollbackTransaction();
          await writer.release();
        }
        assert.deepEqual(await ids(), [41, 42, 43]);
      });
      await t.test('real deadlock rolls back once and requires a fresh preview', async () => {
        await reset();
        const plan = await preview();
        const writer = db.createQueryRunner();
        await writer.connect();
        await writer.startTransaction();
        const started = deferred();
        hooks.started = (id) => started.resolve(id);
        let pending;
        try {
          const repo = writer.manager.getRepository(slc_item_catalog);
          await repo.update({ id: 41 }, { title: 'Writer holds last primary key' });
          await writer.manager
            .createQueryBuilder()
            .insert()
            .into(slc_item_catalog)
            .values(Array.from({ length: 40 }, (_, i) => ({ ...fixture(100 + i), persistentID: `zz:weight:${i}` })))
            .callListeners(false)
            .execute();
          pending = execute(plan);
          const connection = await started.promise;
          await until(() => waiting(connection));
          await repo.update({ id: 42 }, { title: 'Create cycle at first primary key' });
          const result = await pending;
          assert.equal(result.status, 409);
          assert.match(result.body.message, /lock conflict/);
          assert.equal((await execute(plan)).status, 409);
          assert.equal(transactions, 1);
          assert.deepEqual(searchCalls, []);
        } finally {
          if (writer.isTransactionActive) await writer.rollbackTransaction();
          await writer.release();
          if (pending) await pending;
        }
        assert.deepEqual(await ids(), [41, 42, 43]);
      });
      await t.test('a database restriction rolls back the selected deletion and releases all locks', async () => {
        await reset();
        const plan = await preview();
        await db.query('INSERT INTO slc_bulk_delete_blocker (id,item) VALUES (1,?)', [fixture(42).persistentID]);
        const result = await execute(plan);
        assert.equal(result.status, 500);
        assert.deepEqual(await ids(), [41, 42, 43]);
        assert.deepEqual(searchCalls, []);
        assert.equal((await execute(plan)).status, 409);
        assert.equal(transactions, 1);
        await db.query('DELETE FROM slc_bulk_delete_blocker');
        const writer = db.createQueryRunner();
        await writer.connect();
        try {
          await writer.manager
            .getRepository(slc_item_catalog)
            .update({ id: 41 }, { title: 'Locks released after rollback' });
        } finally {
          await writer.release();
        }
      });
      await t.test('validation history blocks preview and late references; classifications still cascade', async () => {
        await reset();
        const repo = db.getRepository(slc_item_catalog);
        const item = await repo.findOneBy({ id: 41 });
        await db.getRepository(ValidationResults).save({ user: 'fixture', item });
        const blocked = await controller.previewBulkDeletion(req({ scope: 'selected', ids: [41] }), response());
        assert.equal(blocked.status, 409);
        await db.query('DELETE FROM validation_results');
        const plan = await preview([41]);
        await db.getRepository(ValidationResults).save({ user: 'fixture', item });
        assert.equal((await execute(plan)).status, 409);
        assert.deepEqual(await ids(), [41, 42, 43]);
        await db.query('DELETE FROM validation_results');
        const ontology = await db
          .getRepository(OntologyClasses)
          .save({ class_uri: 'urn:slc:test-class', label: 'Fixture' });
        await db.getRepository(ItemClassification).save({ item, ontologyClass: ontology });
        const renewed = await preview([41]);
        assert.equal((await execute(renewed)).status, 200);
        assert.equal(await db.getRepository(ItemClassification).count(), 0);
        assert.equal(await db.getRepository(OntologyClasses).count(), 1);
      });
      await t.test(
        'catalog locks release at commit before external search; recovery only cleans confirmed IDs',
        async () => {
          await reset();
          const plan = await preview([41]);
          let fail = true;
          hooks.search = async () => {
            assert.deepEqual(await ids(), [42, 43], 'database deletion committed before search');
            const writer = db.createQueryRunner();
            await writer.connect();
            try {
              await writer.query('SET SESSION innodb_lock_wait_timeout = 1');
              await writer.manager
                .getRepository(slc_item_catalog)
                .update({ id: 43 }, { title: 'Unselected writer during search' });
            } finally {
              await writer.query('SET SESSION innodb_lock_wait_timeout = 50');
              await writer.release();
            }
            if (fail) throw Error('Fixture search unavailable');
          };
          const result = await execute(plan);
          assert.equal(result.status, 502);
          assert.equal(result.body.deleted, true);
          assert.ok(result.body.recoveryToken);
          fail = false;
          const recovery = await controller.executeBulkDeletion(
            req({ recoveryToken: result.body.recoveryToken }),
            response(),
          );
          assert.equal(recovery.status, 200);
          assert.equal(recovery.body.recovered, true);
          assert.deepEqual(await ids(), [42, 43]);
          assert.deepEqual(
            searchCalls.map((call) => call.ids),
            [[41], [41]],
          );
          assert.equal((await execute(plan)).status, 409);
        },
      );
      await t.test('catalog isolation and historical usage survive SLC deletion', async () => {
        await reset();
        const protectedModels = [slc_tools_catalog, dataset_catalog, UsageEvent, HistoricalUsage];
        const snapshot = () =>
          Promise.all(protectedModels.map((model) => db.getRepository(model).find({ order: { id: 'ASC' } })));
        const before = await snapshot();
        const plan = await preview([41]);
        hooks.locked = async () => {
          const writer = db.createQueryRunner();
          await writer.connect();
          await writer.startTransaction();
          try {
            await writer.manager
              .getRepository(slc_tools_catalog)
              .update({ id: 41 }, { platform_name: 'Independent tool writer' });
            await writer.manager
              .getRepository(dataset_catalog)
              .update({ id: 41 }, { title: 'Independent dataset writer' });
          } finally {
            await writer.rollbackTransaction();
            await writer.release();
          }
        };
        assert.equal((await execute(plan)).status, 200);
        assert.deepEqual(await snapshot(), before);
      });
      for (const size of [1000, 5000]) {
        await t.test(`${size} catalog rows: key-only PRIMARY scan plan and measured acquisition cost`, async () => {
          await reset();
          await db.query('DELETE FROM slc_item_catalog');
          await db
            .createQueryBuilder()
            .insert()
            .into(slc_item_catalog)
            .values(Array.from({ length: size }, (_, i) => fixture(i + 1)))
            .callListeners(false)
            .execute();
          const plan = await preview([41]);
          let began, elapsed;
          hooks.started = () => {
            began = performance.now();
          };
          hooks.locked = async (rows, manager, builder) => {
            elapsed = performance.now() - began;
            assert.equal(rows.length, size);
            assert.ok(
              rows.every(
                (row) =>
                  Object.keys(row)
                    .filter((key) => row[key] !== undefined)
                    .sort()
                    .join(',') === 'id,persistentID',
              ),
            );
            const [query, parameters] = builder.getQueryAndParameters();
            const explain = await manager.query('EXPLAIN ' + query, parameters);
            assert.equal(explain[0].key, 'PRIMARY');
            assert.doesNotMatch(String(explain[0].Extra ?? ''), /filesort/i);
          };
          assert.equal((await execute(plan)).status, 200);
          console.log(JSON.stringify({ catalogRows: size, selectedRows: 1, lockAcquisitionMs: elapsed }));
          assert.equal((await ids()).length, size - 1);
        });
      }
    } finally {
      Object.assign(AppDataSource, original);
      bundleRelationships.transaction = originalRelationshipTransaction;
      AppDataSource.manager.getRepository = originalManagerRepo;
      for (const [key, value] of searchOriginal) meilisearchService[key] = value;
      if (db?.isInitialized) await db.destroy();
      if (admin) {
        try {
          await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
        } finally {
          await admin.end();
        }
      }
    }
  },
);
