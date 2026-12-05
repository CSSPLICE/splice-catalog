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
import { UsageEvent } from '../src/db/entities/UsageEvent.ts';
import { ValidationResults } from '../src/db/entities/ValidationResults.ts';
import { ValidationJob } from '../src/db/entities/ValidationJob.ts';
import { ValidationJobConstraint } from '../src/db/entities/ValidationJobConstraint.ts';
import { OntologyClasses } from '../src/db/entities/OntologyClass.ts';
import { ItemClassification } from '../src/db/entities/ItemClassification.ts';
import { meilisearchService } from '../src/services/MeilisearchService.ts';

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test(
  'individual catalog deletion against disposable MySQL: real locks, rollback, foreign keys and history',
  {
    skip:
      process.env.CATALOG_DELETE_TEST_MYSQL !== 'disposable'
        ? 'Requires an explicitly opted-in disposable MySQL instance'
        : false,
    timeout: 60000,
  },
  async (t) => {
    // Never use application DB_* settings, existing schemas, or the application DataSource connection.
    const port = Number(process.env.CATALOG_DELETE_TEST_MYSQL_PORT);
    assert.ok(
      Number.isInteger(port) && port > 1024 && port <= 65535 && port !== 3306,
      'Use a dedicated disposable port',
    );
    const schema = `splice_delete_test_${randomBytes(8).toString('hex')}`;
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
      { path: '/toolcatalog', model: slc_tools_catalog, field: 'platform_name', noun: 'tool', blocker: 'tool_id' },
      { path: '/datasetcatalog', model: dataset_catalog, field: 'title', noun: 'dataset', blocker: 'dataset_id' },
    ];
    let admin, db, server, base, protectedBefore;
    const protectedTables = [
      'slc_item_catalog',
      'usage_events',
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
    function remove(catalog) {
      return fetch(`${base}${catalog.path}/42`, {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json', 'X-SPLICE-CSRF': '1' },
        body: '{}',
      });
    }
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
      AppDataSource.initialize = AppDataSource.createQueryRunner = AppDataSource.getRepository = forbidden;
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
        req.oidc = { isAuthenticated: () => true, user: { 'https://roles': ['admin'] } };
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
          AppDataSource.transaction = (work) => db.transaction(work);
          await db.query('DELETE FROM phase2a_delete_blocker');
          for (const model of [slc_tools_catalog, dataset_catalog])
            await db.getRepository(model).delete({ id: In([41, 42, 43]) });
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
        await t.test(`${catalog.noun}: real removal preserves overlapping IDs and all histories`, async () => {
          await reset();
          const other = catalogs.find((entry) => entry !== catalog);
          const otherBefore = await db.getRepository(other.model).find({ order: { id: 'ASC' } });
          const response = await remove(catalog);
          assert.equal(response.status, 200);
          assert.equal((await response.json()).id, 42);
          assert.deepEqual(
            (await db.getRepository(catalog.model).find({ order: { id: 'ASC' } })).map((row) => row.id),
            [41, 43],
          );
          assert.deepEqual(await db.getRepository(other.model).find({ order: { id: 'ASC' } }), otherBefore);
          assert.equal((await remove(catalog)).status, 404);
        });
        await t.test(`${catalog.noun}: a real restrictive foreign key returns 409 without deletion`, async () => {
          await reset();
          await db.query(`INSERT INTO phase2a_delete_blocker (id, ${catalog.blocker}) VALUES (1, 42)`);
          const response = await remove(catalog);
          assert.equal(response.status, 409);
          assert.equal((await response.json()).deleted, undefined);
          assert.ok(await db.getRepository(catalog.model).findOneBy({ id: 42 }));
          assert.equal((await db.query('SELECT * FROM phase2a_delete_blocker')).length, 1);
        });
        await t.test(`${catalog.noun}: an exception after SQL removal rolls the transaction back`, async () => {
          await reset();
          const before = await db.getRepository(catalog.model).find({ order: { id: 'ASC' } });
          let attempts = 0;
          AppDataSource.transaction = (work) =>
            db.transaction(async (manager) => {
              attempts++;
              await work(manager);
              throw new Error('Fixture failure before commit');
            });
          assert.equal((await remove(catalog)).status, 500);
          assert.equal(attempts, 1);
          assert.deepEqual(await db.getRepository(catalog.model).find({ order: { id: 'ASC' } }), before);
        });
        await t.test(`${catalog.noun}: deletion waits for a concurrent writer and locks the latest row`, async () => {
          await reset();
          const writer = db.createQueryRunner();
          const attempted = deferred();
          let pending;
          await writer.connect();
          await writer.startTransaction();
          try {
            await writer.manager
              .getRepository(catalog.model)
              .findOne({ where: { id: 42 }, lock: { mode: 'pessimistic_write' } });
            await writer.manager.getRepository(catalog.model).update(42, { [catalog.field]: 'Concurrent title' });
            AppDataSource.transaction = (work) =>
              db.transaction((manager) =>
                work({
                  getRepository(model) {
                    const repo = manager.getRepository(model);
                    return {
                      findOne(options) {
                        attempted.resolve();
                        return repo.findOne(options);
                      },
                      remove: repo.remove.bind(repo),
                    };
                  },
                }),
              );
            let settled = false;
            pending = remove(catalog).then((response) => {
              settled = true;
              return response;
            });
            await attempted.promise;
            await delay(25);
            assert.equal(settled, false, 'delete must wait for the writer row lock');
            await writer.commitTransaction();
            const response = await pending;
            assert.equal(response.status, 200);
            assert.match((await response.json()).message, /Concurrent title/);
          } finally {
            if (writer.isTransactionActive) await writer.rollbackTransaction();
            await writer.release();
            if (pending) await pending;
          }
        });
        await t.test(`${catalog.noun}: two concurrent requests remove once and return 200/404`, async () => {
          await reset();
          const responses = await Promise.all([remove(catalog), remove(catalog)]);
          assert.deepEqual(responses.map((response) => response.status).sort(), [200, 404]);
          assert.equal(await db.getRepository(catalog.model).count(), 2);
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
