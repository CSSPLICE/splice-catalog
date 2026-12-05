import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import mysql from 'mysql2/promise';
import { DataSource, In } from 'typeorm';
import toolsRoutes from '../src/routes/toolsCatalog.ts';
import datasetRoutes from '../src/routes/datasetCatalog.ts';
import { AppDataSource } from '../src/db/data-source.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { slc_tools_catalog } from '../src/db/entities/SLCToolsCatalog.ts';
import { dataset_catalog } from '../src/db/entities/DatasetCatalog.ts';
import { HistoricalUsage } from '../src/db/entities/HistoricalUsage.ts';
import { UsageEvent } from '../src/db/entities/UsageEvent.ts';
import { ValidationResults } from '../src/db/entities/ValidationResults.ts';
import { ValidationJob } from '../src/db/entities/ValidationJob.ts';
import { ValidationJobConstraint } from '../src/db/entities/ValidationJobConstraint.ts';
import { OntologyClasses } from '../src/db/entities/OntologyClass.ts';
import { ItemClassification } from '../src/db/entities/ItemClassification.ts';
import { CatalogDeletionConfirmationService } from '../src/services/CatalogDeletionConfirmationService.ts';
import { meilisearchService } from '../src/services/MeilisearchService.ts';

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test(
  'bulk catalog deletion against disposable MySQL: snapshots, locks, atomicity and history',
  {
    skip:
      process.env.CATALOG_DELETE_TEST_MYSQL !== 'disposable'
        ? 'Requires an explicitly opted-in disposable MySQL instance'
        : false,
    timeout: 120000,
  },
  async (t) => {
    // Never use application DB_* settings, existing schemas, or the application DataSource connection.
    const port = Number(process.env.CATALOG_DELETE_TEST_MYSQL_PORT);
    assert.ok(
      Number.isInteger(port) && port > 1024 && port <= 65535 && port !== 3306,
      'Use a dedicated disposable port',
    );
    const schema = `splice_bulk_delete_test_${randomBytes(8).toString('hex')}`;
    const connection = {
      host: '127.0.0.1',
      port,
      user: 'root',
      password: process.env.CATALOG_DELETE_TEST_MYSQL_PASSWORD || 'phase2a-disposable-only',
    };
    const original = Object.fromEntries(
      ['transaction', 'getRepository', 'initialize', 'createQueryRunner'].map((key) => [key, AppDataSource[key]]),
    );
    const originalBaseURL = process.env.baseURL;
    const searchOriginal = new Map();
    const searchCalls = [];
    const catalogs = [
      {
        path: '/toolcatalog',
        model: slc_tools_catalog,
        field: 'platform_name',
        noun: 'tool',
        blocker: 'tool_id',
        ack: 'DELETE TOOLS CATALOG',
      },
      {
        path: '/datasetcatalog',
        model: dataset_catalog,
        field: 'title',
        noun: 'dataset',
        blocker: 'dataset_id',
        ack: 'DELETE DATASET CATALOG',
      },
    ];
    let admin, db, server, base, protectedBefore;
    let subject = 'fixture-admin',
      sequence = 0;
    const protectedTables = [
      'slc_item_catalog',
      'usage_events',
      'historical_usage',
      'validation_results',
      'validation_job',
      'validation_job_constraint',
      'item_classification',
    ];
    async function snapshot(tables) {
      return JSON.parse(
        JSON.stringify(await Promise.all(tables.map((table) => db.query(`SELECT * FROM \`${table}\` ORDER BY id`)))),
      );
    }
    async function request(catalog, operation, body) {
      const response = await fetch(`${base}${catalog.path}/bulk-delete/${operation}`, {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json', 'X-SPLICE-CSRF': '1' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    }
    const preview = async (catalog, ids = [41, 42]) => {
      const result = await request(catalog, 'preview', { scope: 'selected', ids });
      assert.equal(result.status, 200);
      return result.body;
    };
    const execute = (catalog, plan, acknowledgement) =>
      request(catalog, 'execute', {
        confirmationToken: plan.confirmationToken,
        ...(acknowledgement ? { acknowledgement } : {}),
      });
    try {
      admin = await mysql.createConnection(connection);
      await admin.query(`CREATE DATABASE \`${schema}\``);
      db = new DataSource({
        type: 'mysql',
        host: connection.host,
        port,
        username: connection.user,
        password: connection.password,
        database: schema,
        entities: AppDataSource.options.entities,
        synchronize: true,
        logging: false,
      });
      await db.initialize();
      const forbidden = () => {
        throw new Error('Application database access is forbidden');
      };
      AppDataSource.initialize = AppDataSource.createQueryRunner = forbidden;
      AppDataSource.getRepository = (model) => {
        assert.ok([slc_tools_catalog, dataset_catalog].includes(model));
        return db.getRepository(model);
      };
      for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(meilisearchService))) {
        if (key === 'constructor' || typeof meilisearchService[key] !== 'function') continue;
        searchOriginal.set(key, meilisearchService[key]);
        meilisearchService[key] = async () => {
          searchCalls.push(key);
          throw new Error('Unindexed deletion must not access search');
        };
      }
      const slc = await db.getRepository(slc_item_catalog).save(
        {
          id: 42,
          persistentID: 'urn:fixture:42',
          catalog_type: 'SLCItem',
          platform_name: 'Fixture tool',
          title: 'Protected SLC item',
        },
        { listeners: false },
      );
      await db.getRepository(UsageEvent).save(
        ['SLC_ITEM', 'TOOL', 'DATASET'].map((catalogType) => ({
          itemPersistentID: catalogType === 'SLC_ITEM' ? slc.persistentID : '42',
          itemTitle: 'Historical title',
          eventType: 'ENTRY_CLICK',
          catalogType,
          catalogPath: '/fixture',
        })),
      );
      await db
        .getRepository(HistoricalUsage)
        .save(
          ['SLC_ITEM', 'TOOL', 'DATASET'].map((catalogType) => ({
            catalogType,
            legacyCatalogId: 42,
            itemPersistentID: catalogType === 'SLC_ITEM' ? slc.persistentID : null,
            itemTitle: 'Preserved historical title',
            catalogPath: '/fixture',
            viewCount: 123,
            source: 'isolated-fixture',
          })),
        );
      await db.getRepository(ValidationResults).save({ user: 'fixture-user', item: slc });
      const ontology = await db
        .getRepository(OntologyClasses)
        .save({ class_uri: 'urn:fixture:class', label: 'Fixture class' });
      await db.getRepository(ItemClassification).save({ item: slc, ontologyClass: ontology });
      await db.getRepository(ValidationJob).save({ id: 'fixture-job', catalog_type: 'DatasetCatalog' });
      await db
        .getRepository(ValidationJobConstraint)
        .save({ job_id: 'fixture-job', persistentID: '42', property: 'fixture', constraints: {} });
      // Restrictive dependencies exist only in this disposable fixture schema, never in application migrations.
      await db.query(
        'CREATE TABLE phase2a_delete_blocker (id INT PRIMARY KEY, tool_id INT NULL, dataset_id INT NULL, FOREIGN KEY (tool_id) REFERENCES slc_tools_catalog(id) ON DELETE RESTRICT, FOREIGN KEY (dataset_id) REFERENCES dataset_catalog(id) ON DELETE RESTRICT) ENGINE=InnoDB',
      );
      protectedBefore = await snapshot(protectedTables);
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => {
        req.oidc = { isAuthenticated: () => true, user: { sub: subject, 'https://roles': ['admin'] } };
        next();
      });
      app.use('/toolcatalog', toolsRoutes);
      app.use('/datasetcatalog', datasetRoutes);
      server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      base = `http://127.0.0.1:${server.address().port}`;
      process.env.baseURL = base;

      for (const catalog of catalogs) {
        async function reset() {
          subject = `fixture-admin-${++sequence}`;
          AppDataSource.transaction = (work) => db.transaction(work);
          await db.query('DELETE FROM phase2a_delete_blocker');
          for (const model of [slc_tools_catalog, dataset_catalog])
            await db.getRepository(model).delete({ id: In([41, 42, 43, 44]) });
          await db.getRepository(slc_tools_catalog).save(
            [41, 42, 43].map((id) => ({
              id,
              catalog_type: 'SLCToolsCatalog',
              platform_name: 'Fixture tool',
              url: 'https://fixture.test/tool',
            })),
          );
          await db.getRepository(dataset_catalog).save([41, 42, 43].map((id) => ({ id, title: 'Fixture dataset' })));
        }
        await t.test(
          `${catalog.noun} bulk: read-only preview and exact deletion preserve other catalogs and history`,
          async () => {
            await reset();
            const tables = [...protectedTables, 'slc_tools_catalog', 'dataset_catalog'];
            const before = await snapshot(tables);
            const plan = await preview(catalog, [43, 41]);
            assert.deepEqual(plan.ids, [41, 43]);
            assert.deepEqual(await snapshot(tables), before);
            const other = catalogs.find((entry) => entry !== catalog);
            const otherBefore = await db.getRepository(other.model).find({ order: { id: 'ASC' } });
            const result = await execute(catalog, plan);
            assert.equal(result.status, 200);
            assert.deepEqual(result.body.ids, [41, 43]);
            assert.equal(result.body.count, 2);
            assert.deepEqual(
              (await db.getRepository(catalog.model).find()).map((row) => row.id),
              [42],
            );
            assert.deepEqual(await db.getRepository(other.model).find({ order: { id: 'ASC' } }), otherBefore);
          },
        );
        await t.test(
          `${catalog.noun} bulk: typed whole-catalog acknowledgement never expands to new inserts`,
          async () => {
            await reset();
            const plan = await preview(catalog, [41, 42, 43]);
            assert.equal(plan.requiredAcknowledgement, catalog.ack);
            assert.equal((await execute(catalog, plan)).status, 400);
            await db.getRepository(catalog.model).save({
              id: 44,
              [catalog.field]: 'New record',
              ...(catalog.noun === 'tool' ? { catalog_type: 'SLCToolsCatalog', url: 'https://fixture.test/new' } : {}),
            });
            const result = await execute(catalog, plan, catalog.ack);
            assert.equal(result.status, 200);
            assert.deepEqual(result.body.ids, [41, 42, 43]);
            assert.deepEqual(
              (await db.getRepository(catalog.model).find()).map((row) => row.id),
              [44],
            );
          },
        );
        await t.test(`${catalog.noun} bulk: full-catalog coverage is rechecked inside execution`, async () => {
          await reset();
          const plan = await preview(catalog);
          assert.equal(plan.requiredAcknowledgement, null);
          await db.getRepository(catalog.model).delete(43);
          assert.equal((await execute(catalog, plan, catalog.ack)).status, 409);
          assert.equal(await db.getRepository(catalog.model).count(), 2);
          const renewed = await preview(catalog);
          assert.equal(renewed.requiredAcknowledgement, catalog.ack);
          assert.equal((await execute(catalog, renewed, catalog.ack)).status, 200);
        });
        for (const change of ['modified', 'deleted']) {
          await t.test(`${catalog.noun} bulk: a ${change} confirmed row prevents all deletion`, async () => {
            await reset();
            const plan = await preview(catalog);
            if (change === 'modified')
              await db.getRepository(catalog.model).update(42, { [catalog.field]: 'Concurrent edit' });
            else await db.getRepository(catalog.model).delete(42);
            const before = await db.getRepository(catalog.model).find({ order: { id: 'ASC' } });
            assert.equal((await execute(catalog, plan)).status, 409);
            assert.deepEqual(await db.getRepository(catalog.model).find({ order: { id: 'ASC' } }), before);
          });
        }
        await t.test(`${catalog.noun} bulk: restrictive foreign keys roll back the whole selection`, async () => {
          await reset();
          await db.query(`INSERT INTO phase2a_delete_blocker (id, ${catalog.blocker}) VALUES (1, 42)`);
          const plan = await preview(catalog);
          const before = await db.getRepository(catalog.model).find({ order: { id: 'ASC' } });
          const result = await execute(catalog, plan);
          assert.equal(result.status, 409);
          assert.equal(result.body.deleted, undefined);
          assert.deepEqual(await db.getRepository(catalog.model).find({ order: { id: 'ASC' } }), before);
          assert.equal((await db.query('SELECT * FROM phase2a_delete_blocker')).length, 1);
          assert.equal((await execute(catalog, plan)).status, 409);
        });
        await t.test(`${catalog.noun} bulk: failure after SQL removal rolls back and cannot replay`, async () => {
          await reset();
          const plan = await preview(catalog);
          const before = await db.getRepository(catalog.model).find({ order: { id: 'ASC' } });
          let attempts = 0;
          AppDataSource.transaction = (work) =>
            db.transaction(async (manager) => {
              attempts++;
              await work(manager);
              throw new Error('Fixture failure before commit');
            });
          assert.equal((await execute(catalog, plan)).status, 500);
          assert.deepEqual(await db.getRepository(catalog.model).find({ order: { id: 'ASC' } }), before);
          assert.equal((await execute(catalog, plan)).status, 409);
          assert.equal(attempts, 1);
        });
        await t.test(
          `${catalog.noun} bulk: real row locks wait for writers, then reject changed metadata`,
          async () => {
            await reset();
            const plan = await preview(catalog, [42, 41]);
            const writer = db.createQueryRunner(),
              attempted = deferred();
            let pending;
            await writer.connect();
            await writer.startTransaction();
            try {
              await writer.manager
                .getRepository(catalog.model)
                .findOne({ where: { id: 42 }, lock: { mode: 'pessimistic_write' } });
              await writer.manager.getRepository(catalog.model).update(42, { [catalog.field]: 'Locked edit' });
              AppDataSource.transaction = (work) =>
                db.transaction((manager) =>
                  work({
                    getRepository(model) {
                      const repo = manager.getRepository(model);
                      return {
                        find(options) {
                          assert.equal(options.where, undefined);
                          assert.deepEqual(options.order, { id: 'ASC' });
                          assert.deepEqual(options.lock, { mode: 'pessimistic_write' });
                          attempted.resolve();
                          return repo.find(options);
                        },
                        count: repo.count.bind(repo),
                        remove: repo.remove.bind(repo),
                      };
                    },
                  }),
                );
              let settled = false;
              pending = execute(catalog, plan).then((result) => {
                settled = true;
                return result;
              });
              await attempted.promise;
              await delay(25);
              assert.equal(settled, false);
              await writer.commitTransaction();
              assert.equal((await pending).status, 409);
              assert.equal(await db.getRepository(catalog.model).count(), 3);
            } finally {
              if (writer.isTransactionActive) await writer.rollbackTransaction();
              await writer.release();
              if (pending) await pending;
            }
          },
        );
        await t.test(`${catalog.noun} bulk: concurrent submits consume one token before database work`, async () => {
          await reset();
          const plan = await preview(catalog);
          let attempts = 0;
          AppDataSource.transaction = (work) => {
            attempts++;
            return db.transaction(work);
          };
          const results = await Promise.all([execute(catalog, plan), execute(catalog, plan)]);
          assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
          assert.equal(attempts, 1);
          assert.equal(await db.getRepository(catalog.model).count(), 1);
        });
        await t.test(
          `${catalog.noun} bulk: lost commit acknowledgement never retries the committed deletion`,
          async () => {
            await reset();
            const plan = await preview(catalog);
            let attempts = 0;
            AppDataSource.transaction = async (work) => {
              attempts++;
              await db.transaction(work);
              throw new Error('Fixture lost commit acknowledgement');
            };
            const result = await execute(catalog, plan);
            assert.equal(result.status, 500);
            assert.equal(result.body.deleted, undefined);
            assert.equal(await db.getRepository(catalog.model).count(), 1);
            assert.equal((await execute(catalog, plan)).status, 409);
            assert.equal(attempts, 1);
          },
        );
        await t.test(`${catalog.noun} bulk: success is withheld until the actual commit`, async () => {
          await reset();
          const plan = await preview(catalog),
            ready = deferred(),
            release = deferred();
          AppDataSource.transaction = (work) =>
            db.transaction(async (manager) => {
              const result = await work(manager);
              ready.resolve();
              await release.promise;
              return result;
            });
          let settled = false;
          const pending = execute(catalog, plan).then((result) => {
            settled = true;
            return result;
          });
          await ready.promise;
          try {
            assert.equal(settled, false);
            assert.equal(await db.getRepository(catalog.model).count(), 3);
          } finally {
            release.resolve();
          }
          assert.equal((await pending).status, 200);
          assert.equal(await db.getRepository(catalog.model).count(), 1);
        });
        // Each QueryRunner owns an independent MySQL connection. Never use the application DB.
        async function waitForBlocked(connectionId) {
          for (let attempt = 0; attempt < 300; attempt++) {
            const rows = await db.query(
              'SELECT w.REQUESTING_THREAD_ID FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID = w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_ID = ?',
              [connectionId],
            );
            if (rows.length) return;
            await delay(10);
          }
          assert.fail('Expected a real InnoDB lock wait');
        }
        function pauseExecution({ rollback = false, timeout = false } = {}) {
          const acquired = deferred(),
            release = deferred(),
            started = deferred();
          AppDataSource.transaction = (work) =>
            db.transaction(async (manager) => {
              const [{ id }] = await manager.query('SELECT CONNECTION_ID() AS id');
              if (timeout) await manager.query('SET SESSION innodb_lock_wait_timeout = 1');
              started.resolve(id);
              try {
                return await work({
                  getRepository(model) {
                    const repo = manager.getRepository(model);
                    return {
                      async find(options) {
                        assert.equal(options.where, undefined, 'catalog locks are acquired before selection');
                        assert.deepEqual(options.order, { id: 'ASC' });
                        const rows = await repo.find(options);
                        acquired.resolve(rows.map((row) => row.id));
                        await release.promise;
                        if (rollback) throw new Error('Fixture rollback after acquiring catalog locks');
                        return rows;
                      },
                      count() {
                        assert.fail('Execution must derive coverage from locked rows');
                      },
                      remove: repo.remove.bind(repo),
                    };
                  },
                });
              } finally {
                if (timeout) await manager.query('SET SESSION innodb_lock_wait_timeout = 50');
              }
            });
          return { acquired, release, started };
        }
        await t.test(
          `${catalog.noun} concurrency: unselected deletion before acquisition changes coverage`,
          async () => {
            await reset();
            const plan = await preview(catalog);
            const writer = db.createQueryRunner();
            await writer.connect();
            await writer.startTransaction();
            const gate = pauseExecution();
            let pending;
            try {
              await writer.manager.getRepository(catalog.model).delete(43);
              pending = execute(catalog, plan);
              await waitForBlocked(await gate.started.promise);
              await writer.commitTransaction();
              assert.deepEqual(await gate.acquired.promise, [41, 42]);
              gate.release.resolve();
              assert.equal((await pending).status, 409);
              assert.deepEqual(
                (await db.getRepository(catalog.model).find()).map((row) => row.id),
                [41, 42],
              );
            } finally {
              gate.release.resolve();
              if (writer.isTransactionActive) await writer.rollbackTransaction();
              await writer.release();
              if (pending) await pending;
            }
          },
        );
        for (const operation of ['delete', 'modify', 'insert', 'rollback']) {
          await t.test(
            `${catalog.noun} concurrency: ${operation} waits behind catalog locks and locks release`,
            async () => {
              await reset();
              const plan = await preview(catalog, [41]);
              const gate = pauseExecution({ rollback: operation === 'rollback' });
              const pending = execute(catalog, plan);
              const writer = db.createQueryRunner();
              await writer.connect();
              const [{ id }] = await writer.query('SELECT CONNECTION_ID() AS id');
              let write;
              try {
                assert.deepEqual(await gate.acquired.promise, [41, 42, 43]);
                const repo = writer.manager.getRepository(catalog.model);
                write =
                  operation === 'insert'
                    ? repo.insert({
                        id: 44,
                        [catalog.field]: 'Concurrent insert',
                        ...(catalog.noun === 'tool'
                          ? { catalog_type: 'SLCToolsCatalog', url: 'https://fixture.test/new' }
                          : {}),
                      })
                    : operation === 'modify'
                      ? repo.update(43, { [catalog.field]: 'Concurrent modification' })
                      : repo.delete(43);
                await waitForBlocked(id);
                gate.release.resolve();
                assert.equal((await pending).status, operation === 'rollback' ? 500 : 200);
                await write;
                const remaining = await repo.find({ order: { id: 'ASC' } });
                assert.deepEqual(
                  remaining.map((row) => row.id),
                  operation === 'insert'
                    ? [42, 43, 44]
                    : operation === 'modify'
                      ? [42, 43]
                      : operation === 'rollback'
                        ? [41, 42]
                        : [42],
                );
                if (operation === 'modify') assert.equal(remaining[1][catalog.field], 'Concurrent modification');
              } finally {
                gate.release.resolve();
                await pending;
                if (write) await write;
                await writer.release();
              }
            },
          );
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
            `${catalog.noun} concurrency: independent administrators ${JSON.stringify(selections)}`,
            async () => {
              await reset();
              const service = new CatalogDeletionConfirmationService();
              const key = catalog.noun === 'tool' ? 'tools' : 'datasets';
              const first = await service.preview(key, 'first-admin', { scope: 'selected', ids: selections[0] });
              const second = await service.preview(key, 'second-admin', { scope: 'selected', ids: selections[1] });
              const gate = pauseExecution();
              const firstExecution = service.execute(key, 'first-admin', {
                confirmationToken: first.confirmationToken,
              });
              await gate.acquired.promise;
              const secondStarted = deferred();
              AppDataSource.transaction = (work) =>
                db.transaction(async (manager) => {
                  const [{ id }] = await manager.query('SELECT CONNECTION_ID() AS id');
                  secondStarted.resolve(id);
                  return work(manager);
                });
              const secondExecution = service
                .execute(key, 'second-admin', { confirmationToken: second.confirmationToken })
                .then(
                  () => 200,
                  (error) => error.status,
                );
              try {
                // The first transaction still owns all rows while the second starts.
                await waitForBlocked(await secondStarted.promise);
              } finally {
                gate.release.resolve();
              }
              assert.equal((await firstExecution).success, true);
              assert.equal(await secondExecution, selections[0].length === 1 ? 200 : 409);
            },
          );
        }
        await t.test(`${catalog.noun} concurrency: real lock timeout rolls back and never replays`, async () => {
          await reset();
          const plan = await preview(catalog);
          const writer = db.createQueryRunner();
          await writer.connect();
          await writer.startTransaction();
          const gate = pauseExecution({ timeout: true });
          gate.release.resolve();
          try {
            await writer.manager
              .getRepository(catalog.model)
              .findOne({ where: { id: 41 }, lock: { mode: 'pessimistic_write' } });
            const result = await execute(catalog, plan);
            assert.equal(result.status, 409);
            assert.match(result.body.message, /lock conflict/);
            assert.equal((await execute(catalog, plan)).status, 409);
            assert.equal(await db.getRepository(catalog.model).count(), 3);
          } finally {
            await writer.rollbackTransaction();
            await writer.release();
          }
          // New independent writer verifies the failed transaction released any acquired locks.
          await db.getRepository(catalog.model).update(42, { [catalog.field]: 'After timeout' });
        });
        await t.test(`${catalog.noun} concurrency: a real deadlock fails closed without replay`, async () => {
          await reset();
          const plan = await preview(catalog);
          const writer = db.createQueryRunner();
          await writer.connect();
          await writer.startTransaction();
          const gate = pauseExecution();
          gate.release.resolve();
          let pending;
          try {
            const repo = writer.manager.getRepository(catalog.model);
            await repo.update(43, { [catalog.field]: 'Uncommitted writer' });
            // Give the writer greater rollback weight so InnoDB selects the bulk
            // operation as the deadlock victim. All fixture inserts roll back.
            await repo.insert(
              Array.from({ length: 40 }, (_, index) => ({
                id: 100 + index,
                [catalog.field]: 'Uncommitted fixture',
                ...(catalog.noun === 'tool'
                  ? { catalog_type: 'SLCToolsCatalog', url: 'https://fixture.test/new' }
                  : {}),
              })),
            );
            pending = execute(catalog, plan);
            await waitForBlocked(await gate.started.promise);
            await repo.update(41, { [catalog.field]: 'Create deadlock cycle' });
            const result = await pending;
            assert.equal(result.status, 409);
            assert.match(result.body.message, /lock conflict/);
            assert.equal((await execute(catalog, plan)).status, 409);
          } finally {
            if (writer.isTransactionActive) await writer.rollbackTransaction();
            await writer.release();
            if (pending) await pending;
          }
          assert.deepEqual(
            (await db.getRepository(catalog.model).find()).map((row) => row.id),
            [41, 42, 43],
          );
        });
        assert.deepEqual(await snapshot(protectedTables), protectedBefore);
        assert.deepEqual(searchCalls, []);
      }
    } finally {
      Object.assign(AppDataSource, original);
      for (const [key, value] of searchOriginal) meilisearchService[key] = value;
      if (originalBaseURL === undefined) delete process.env.baseURL;
      else process.env.baseURL = originalBaseURL;
      if (server) await new Promise((done) => server.close(done));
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
