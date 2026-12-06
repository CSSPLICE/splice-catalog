import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import mysql from 'mysql2/promise';
import { DataSource, QueryFailedError } from 'typeorm';
import express from 'express';
import puppeteer from 'puppeteer';
import datasetRoutes from '../src/routes/datasetCatalog.ts';
import { SeedInitialData1764779460569 } from '../src/db/migrations/1764779460569-SeedInitialData.ts';
import { DATASET_EDIT_SCHEMA, datasetEditFields } from '../src/dtos/DatasetCatalogEditDTO.ts';
import { ViewController } from '../src/controllers/ViewController.ts';
import { AppDataSource } from '../src/db/data-source.ts';
import { slc_tools_catalog } from '../src/db/entities/SLCToolsCatalog.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { dataset_catalog } from '../src/db/entities/DatasetCatalog.ts';
import { UsageEvent } from '../src/db/entities/UsageEvent.ts';
import { HistoricalUsage } from '../src/db/entities/HistoricalUsage.ts';
import { meilisearchService } from '../src/services/MeilisearchService.ts';
import { catalogRenderHelpers } from '../src/utils/catalogRendering.ts';
import { catalogReturnPath } from '../src/utils/catalogNavigation.ts';
import { hasRole } from '../src/middleware/middleware.ts';

const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const cache = resolve('node_modules/.cache/usage-dashboard');
const credential = '{"key":"PRIVATE_TOOL_KEY","secret":"PRIVATE_TOOL_SECRET"}';
const fixture = (id) => ({
  id,
  title: `Dataset ${id}`,
  platform: 'Study platform',
  resource_url: 'https://fixture.test/dataset',
  description: 'Computing education dataset',
  publisher: null,
  data_formats: 'CSV; JSON',
  data_type: ' Programming; surveys ',
  keywords: '[ "programming", "education, research" ]',
  contributors: '[ { "displayName": "Sanitized Author", "affiliation": "Example University" } ]',
  programming_language: null,
  country: '',
  sample_size: '~350',
  task_number: '6 assignments',
  units_number: 'F15: 100; Total: 200',
  data_collection_start_date: '2015',
  data_collection_end_date: null,
  publication_year: 2017,
  number_of_semesters: 5,
  fairness_score: 'Total score: 27% (initial)\nFindability: 2.5 of 7',
});
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test(
  'Dataset editing: actual MySQL transactions, security, confidentiality and shared browser editor',
  {
    skip:
      process.env.DATASET_EDIT_TEST_MYSQL !== 'disposable'
        ? 'Requires an explicitly opted-in disposable MySQL instance'
        : false,
    timeout: 120000,
  },
  async (t) => {
    const port = Number(process.env.DATASET_EDIT_TEST_MYSQL_PORT);
    assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535 && port !== 3306);
    const schema = 'splice_dataset_edit_' + randomBytes(8).toString('hex');
    const config = {
      host: '127.0.0.1',
      port,
      user: 'root',
      password: process.env.DATASET_EDIT_TEST_MYSQL_PASSWORD || 'phase2b-disposable-only',
    };
    const originals = Object.fromEntries(
      ['transaction', 'getRepository', 'initialize', 'createQueryRunner'].map((key) => [key, AppDataSource[key]]),
    );
    const originalURL = process.env.baseURL;
    const searchOriginals = new Map();
    const searchCalls = [];
    let admin,
      db,
      server,
      base,
      browser,
      failure = null,
      transactions = 0;
    const usage = [];
    const updates = [];
    const protectedTables = ['slc_item_catalog', 'slc_tools_catalog', 'usage_events', 'historical_usage'];
    let protectedBefore;
    const snapshot = async () =>
      JSON.parse(
        JSON.stringify(
          await Promise.all(protectedTables.map((table) => db.query(`SELECT * FROM ${table} ORDER BY id`))),
        ),
      );
    const current = () => db.getRepository(dataset_catalog).findOneBy({ id: 41 });
    const request = async (path, body, options = {}) => {
      const response = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Origin: base,
          'Content-Type': 'application/json',
          'X-SPLICE-CSRF': '1',
          'x-fixture-role': options.role || 'admin',
          ...options.headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const raw = await response.text();
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        data = raw;
      }
      return { status: response.status, data, raw, headers: response.headers };
    };
    const update = (body, id = 41, options) => request(`/datasetcatalog/item/${id}/update`, body, options);
    function normalTransactions() {
      AppDataSource.transaction = (work) =>
        db.transaction(async (manager) => {
          transactions++;
          if (failure === 'load') throw new Error('PRIVATE_DATABASE_FAILURE');
          if (failure === 'deadlock')
            throw new QueryFailedError(
              'Private SQL',
              [],
              Object.assign(new Error('Private lock'), { code: 'ER_LOCK_DEADLOCK' }),
            );
          const result = await work(manager);
          if (failure === 'rollback') throw new Error('PRIVATE_DATABASE_FAILURE');
          return result;
        });
    }
    async function reset() {
      failure = null;
      transactions = 0;
      updates.length = 0;
      usage.length = 0;
      normalTransactions();
      await db.getRepository(dataset_catalog).clear();
      await db.getRepository(dataset_catalog).save([fixture(41), fixture(42)]);
    }
    async function waitForBlocked(id) {
      for (let attempt = 0; attempt < 300; attempt++) {
        const rows = await db.query(
          'SELECT w.REQUESTING_THREAD_ID FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID = w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_ID = ?',
          [id],
        );
        if (rows.length) return;
        await delay(10);
      }
      assert.fail('Expected a real MySQL lock wait');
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
      // Exercise the exact original Dataset DDL in this disposable schema.
      // Other migration statements are deliberately not executed.
      await new SeedInitialData1764779460569().up({
        query: async (sql) => {
          if (sql.startsWith('CREATE TABLE `dataset_catalog`')) {
            await db.query('DROP TABLE dataset_catalog');
            await db.query(sql);
          }
        },
      });
      AppDataSource.initialize = AppDataSource.createQueryRunner = () => {
        throw new Error('Application database access forbidden');
      };
      AppDataSource.getRepository = (model) => {
        assert.equal(model, dataset_catalog, 'Only the Dataset repository may be used');
        return db.getRepository(model);
      };
      for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(meilisearchService))) {
        if (key === 'constructor' || typeof meilisearchService[key] !== 'function') continue;
        searchOriginals.set(key, meilisearchService[key]);
        meilisearchService[key] = async () => {
          searchCalls.push(key);
          throw new Error('Datasets must never access Meilisearch');
        };
      }
      await db
        .getRepository(slc_item_catalog)
        .save(
          { id: 41, catalog_type: 'SLCItem', persistentID: 'urn:protected', title: 'Protected content' },
          { listeners: false },
        );
      await db.getRepository(slc_tools_catalog).save({
        id: 41,
        catalog_type: 'SLCToolsCatalog',
        platform_name: 'Protected tool',
        url: 'https://fixture.test/tool',
        lti_credentials: credential,
      });
      await db.getRepository(UsageEvent).save({
        catalogType: 'DATASET',
        eventType: 'ENTRY_CLICK',
        itemPersistentID: '41',
        itemTitle: 'Historical dataset',
      });
      await db.getRepository(HistoricalUsage).save({
        catalogType: 'DATASET',
        legacyCatalogId: 41,
        itemTitle: 'Historical dataset',
        viewCount: 23,
        source: 'isolated-fixture',
      });
      protectedBefore = await snapshot();
      const app = express();
      Object.assign(app.locals, catalogRenderHelpers);
      app.use(express.json());
      app.set('views', resolve('src/views'));
      app.set('view engine', 'ejs');
      app.use((req, res, next) => {
        const role = req.get('x-fixture-role') || 'admin';
        req.oidc = {
          isAuthenticated: () => !['guest', 'stale'].includes(role),
          user:
            role === 'guest'
              ? undefined
              : {
                  sub: 'fixture-admin',
                  nickname: role,
                  'https://roles': role === 'malformed' ? 'admin' : [role === 'stale' ? 'admin' : role],
                },
        };
        Object.assign(res.locals, {
          user: req.oidc.isAuthenticated() ? req.oidc.user : null,
          isAdmin: hasRole(req, 'admin'),
          showLoginButton: false,
        });
        if (req.method === 'POST' && /\/update$/.test(req.path))
          updates.push({ body: req.body, csrf: req.get('x-splice-csrf') });
        next();
      });
      const view = new ViewController();
      app.get('/datasetcatalog', (req, res) => view.datasetCatalogView(req, res));
      app.get('/datasetcatalog/item/:id', (req, res) => view.datasetItemView(req, res));
      app.use('/datasetcatalog', datasetRoutes);
      app.post('/usage/:event', (req, res) => {
        usage.push(req.body);
        res.sendStatus(201);
      });
      app.get('/favicon.ico', (req, res) => res.sendStatus(204));
      app.use(express.static(resolve('src/public')));
      server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      base = `http://127.0.0.1:${server.address().port}`;
      process.env.baseURL = base;

      await t.test('schema and import-path serialization are verified in actual MySQL', async () => {
        await reset();
        const columns = await db.query('SHOW COLUMNS FROM dataset_catalog');
        assert.equal(columns.length, Object.keys(DATASET_EDIT_SCHEMA).length + 1);
        for (const [field, { kind }] of Object.entries(DATASET_EDIT_SCHEMA)) {
          const column = columns.find((c) => c.Field === field);
          assert.equal(column.Null, 'YES');
          assert.equal(
            column.Type,
            ['text', 'list', 'contributors'].includes(kind)
              ? 'text'
              : ['year', 'integer'].includes(kind)
                ? 'int'
                : kind === 'url'
                  ? 'varchar(1024)'
                  : 'varchar(255)',
          );
        }
        const repo = db.getRepository(dataset_catalog);
        const probe = await repo.save(
          repo.create({
            sample_size: 109960,
            data_collection_start_date: 2015,
            data_type: 'Programming',
            fairness_score: 'Total score: 27%',
          }),
        );
        const row = await repo.findOneBy({ id: probe.id });
        assert.equal(row.sample_size, '109960');
        assert.equal(row.data_collection_start_date, '2015');
        assert.equal(typeof row.data_type, 'string');
        assert.equal(row.fairness_score, 'Total score: 27%');
        await assert.rejects(
          repo.save(repo.create({ data_formats: ['CSV', 'JSON'] })),
          (e) => e.driverError.code === 'ER_WRONG_VALUE_COUNT_ON_ROW',
        );
        const coerced = await repo.save(repo.create({ contributors: [{ displayName: 'Sanitized' }] }));
        assert.equal((await repo.findOneBy({ id: coerced.id })).contributors, '[object Object]');
      });
      await t.test('every supported field round-trips with its actual storage type and minimal response', async () => {
        await reset();
        const payload = {};
        for (const [field, { kind }] of Object.entries(DATASET_EDIT_SCHEMA))
          payload[field] =
            kind === 'url'
              ? 'https://fixture.test/new?a=1#part'
              : kind === 'year'
                ? '2024'
                : kind === 'integer'
                  ? 12
                  : kind === 'date'
                    ? '2024-02-29'
                    : field === 'contributors'
                      ? '[{"displayName":"Updated Author","givenName":"A","familyName":"B","identifier":"ID","affiliation":"University"}]'
                      : field === 'keywords'
                        ? '["CSV, JSON","education"]'
                        : ' Updated ' + field + ' ';
        const result = await update(payload);
        assert.equal(result.status, 200);
        assert.deepEqual(Object.keys(result.data).sort(), ['changed', 'id', 'message', 'saved', 'success']);
        assert.equal(result.data.id, 41);
        assert.equal(result.data.changed, true);
        const row = await current();
        for (const [field, value] of Object.entries(payload))
          assert.equal(row[field], field === 'publication_year' ? 2024 : value);
        assert.equal((await update({})).data.changed, false);
        const fields = datasetEditFields(row);
        assert.equal(fields.length, Object.keys(DATASET_EDIT_SCHEMA).length);
        assert.ok(fields.every((field) => !field.locked));
      });
      await t.test('scalar patches and unchanged saves preserve every legacy byte, null and empty value', async () => {
        await reset();
        const before = await current();
        assert.equal((await update({ title: 'Corrected title' })).status, 200);
        assert.deepEqual(await current(), Object.assign(before, { title: 'Corrected title' }));
        const unchanged = await current();
        assert.equal(
          (await update(Object.fromEntries(Object.keys(DATASET_EDIT_SCHEMA).map((key) => [key, unchanged[key]])))).data
            .changed,
          false,
        );
        assert.deepEqual(await current(), unchanged);
        assert.equal(
          (
            await update({
              keywords: JSON.stringify(JSON.parse(before.keywords)),
              contributors: JSON.stringify(JSON.parse(before.contributors)),
            })
          ).data.changed,
          false,
        );
        assert.deepEqual(await current(), unchanged);
      });
      await t.test(
        'nullable fields, empty text, year dates, integers and descriptive counts retain their semantics',
        async () => {
          await reset();
          const payload = {
            description: null,
            data_formats: null,
            keywords: null,
            contributors: null,
            publication_year: '',
            number_of_semesters: null,
            country: '',
            sample_size: 'approximately 350',
            task_number: '6 assignments',
            data_collection_start_date: '2024-02',
            data_collection_end_date: '',
          };
          assert.equal((await update(payload)).status, 200);
          const row = await current();
          assert.equal(row.publication_year, null);
          assert.equal(row.number_of_semesters, null);
          assert.equal((await update({ publication_year: '', number_of_semesters: '' })).data.changed, false);
          assert.equal(row.description, null);
          assert.equal(row.data_formats, null);
          assert.equal(row.contributors, null);
          assert.equal(row.country, '');
          assert.equal(row.data_collection_end_date, '');
          assert.equal(row.sample_size, 'approximately 350');
          assert.equal((await update({ data_collection_start_date: '2025', number_of_semesters: 0 })).status, 200);
        },
      );
      await t.test(
        'JSON lists and contributors are serialized explicitly and survive repeated read/edit cycles',
        async () => {
          await reset();
          for (const field of ['data_formats', 'data_type', 'keywords', 'programming_language', 'country']) {
            await db.query('UPDATE dataset_catalog SET ' + field + '=? WHERE id=41', [
              '[ "existing, value", "日本語" ]',
            ]);
            const value = ['CSV, JSON', 'a;b', '😀', '<script>literal</script>'];
            assert.equal((await update({ [field]: JSON.stringify(value, null, 2) })).status, 200);
            assert.equal((await current())[field], JSON.stringify(value));
            assert.equal((await update({ [field]: JSON.stringify(value) })).data.changed, false);
          }
          assert.equal((await update({ contributors: '[]' })).status, 200);
          assert.equal((await current()).contributors, '[]');
        },
      );
      await t.test(
        'unrecognized and missing contributor structures stay locked without exposing their contents',
        async () => {
          await reset();
          for (const value of [
            '[broken',
            '[object Object]',
            '{"private":"DO_NOT_RENDER_THIS"}',
            '[{"unknown":"DO_NOT_RENDER_THIS"}]',
            null,
            '',
          ]) {
            await db.query('UPDATE dataset_catalog SET contributors=? WHERE id=41', [value]);
            const page = await request('/datasetcatalog/item/41/edit');
            assert.equal(page.status, 200);
            assert.doesNotMatch(page.raw, /DO_NOT_RENDER_THIS/);
            assert.equal((await update({ contributors: '[]' })).status, 422);
            assert.equal((await update({ title: 'Safe correction' })).status, 200);
            assert.equal((await current()).contributors, value);
          }
          await db.query('UPDATE dataset_catalog SET keywords=? WHERE id=41', ['[broken']);
          assert.equal((await update({ keywords: '[]' })).status, 422);
          assert.equal((await current()).keywords, '[broken');
        },
      );
      await t.test('unknown JSON fairness metadata is locked and preserved by scalar corrections', async () => {
        await reset();
        const score = '{"score":27,"unknown":"PRIVATE_SCORE_METADATA"}';
        await db.query('UPDATE dataset_catalog SET fairness_score=? WHERE id=41', [score]);
        const editor = await request('/datasetcatalog/item/41/edit');
        assert.doesNotMatch(editor.raw, /PRIVATE_SCORE_METADATA/);
        assert.equal((await update({ fairness_score: 'Total score: 50%' })).status, 422);
        assert.equal((await update({ title: 'Corrected' })).status, 200);
        assert.equal((await current()).fairness_score, score);
      });
      const invalid = [
        ['fairness_score', '{"score":50}'],
        ['title', ''],
        ['title', null],
        ['description', {}],
        ['description', 42],
        ['resource_url', 'javascript:alert(1)'],
        ['resource_url', '//evil.test'],
        ['resource_url', '/relative'],
        ['resource_url', 'https://user:secret@fixture.test'],
        ['resource_url', 'https://fixture.test/\\evil'],
        ['related_publication_url', 'data:text/html,test'],
        ['publication_year', '1e3'],
        ['publication_year', 0],
        ['publication_year', 10000],
        ['publication_year', 1.5],
        ['number_of_semesters', -1],
        ['number_of_semesters', 2147483648],
        ['number_of_semesters', {}],
        ['data_collection_start_date', '2023-02-29'],
        ['data_collection_end_date', '2024-13'],
        ['data_collection_start_date', '0000'],
        ['keywords', '[broken'],
        ['keywords', '[1]'],
        ['keywords', '{}'],
        ['keywords', ['native array']],
        ['contributors', '[{"unknown":"value"}]'],
        ['contributors', '[{"displayName":42}]'],
        ['contributors', '[null]'],
        ['data_formats', '["invented JSON"]'],
      ];
      for (const [field, { kind }] of Object.entries(DATASET_EDIT_SCHEMA)) {
        if (kind === 'short' || kind === 'date') invalid.push([field, 'x'.repeat(256)]);
        if (kind === 'url') invalid.push([field, 'https://fixture.test/' + 'x'.repeat(1024)]);
        if (kind === 'text' || kind === 'list' || kind === 'contributors') invalid.push([field, '😀'.repeat(16384)]);
      }
      for (const [field, value] of invalid)
        await t.test(`invalid ${field}: ${JSON.stringify(value).slice(0, 40)} is rejected atomically`, async () => {
          await reset();
          const before = await current();
          const result = await update({ publisher: 'Must not save', [field]: value });
          assert.equal(result.status, 422);
          assert.ok(result.data.errors[field]);
          assert.deepEqual(await current(), before);
        });
      await t.test('text byte limits and varchar character limits match MySQL', async () => {
        await reset();
        for (const [field, value] of [
          ['description', 'a'.repeat(65535)],
          ['title', '😀'.repeat(255)],
          ['resource_url', 'https://fixture.test/' + 'x'.repeat(1003)],
        ]) {
          assert.equal((await update({ [field]: value })).status, 200);
          assert.equal((await current())[field], value);
        }
      });
      await t.test('unknown, identity, catalog and prototype fields fail before database work', async () => {
        await reset();
        for (const body of [
          { id: 42 },
          { catalog_type: 'SLCItem' },
          { format: 'CSV' },
          { lti_credentials: 'secret' },
          JSON.parse('{"__proto__":{}}'),
          [],
          null,
        ]) {
          const count = transactions;
          assert.equal((await update(body)).status, 400);
          assert.equal(transactions, count);
        }
      });
      await t.test(
        'safe Dataset return paths preserve query/hash and reject other catalogs and management routes',
        async () => {
          await reset();
          for (const path of ['/datasetcatalog?source=review#records', '/datasetcatalog/item/41#resource']) {
            assert.equal(catalogReturnPath(path, 'datasets'), path);
            assert.equal(
              (await request('/datasetcatalog/item/41/edit?returnTo=' + encodeURIComponent(path))).status,
              200,
            );
          }
          for (const path of [
            'https://evil.test',
            '//evil.test',
            '/admin',
            '/catalog',
            '/toolcatalog',
            '/datasetcatalog/item/0',
            '/datasetcatalog/item/9007199254740992',
            '/datasetcatalog/item/41/edit',
            '/datasetcatalog\\evil',
            '/datasetcatalog\n',
            '/%2F%2Fevil.test',
          ])
            assert.equal(catalogReturnPath(path, 'datasets'), '/datasetcatalog');
          assert.equal(catalogReturnPath('/datasetcatalog'), '/catalog');
          assert.equal(catalogReturnPath('/datasetcatalog', 'tools'), '/toolcatalog');
        },
      );
      await t.test(
        'invalid/missing IDs, authentication, roles and CSRF fail closed with no-store responses',
        async () => {
          await reset();
          for (const id of ['0', '-1', '1.2', '1e2', '9007199254740992', 'bad']) {
            assert.equal((await update({}, id)).status, 400);
            assert.equal((await request(`/datasetcatalog/item/${id}/edit`)).status, 400);
          }
          assert.equal((await update({}, 999)).status, 404);
          assert.equal((await request('/datasetcatalog/item/999/edit')).status, 404);
          for (const role of ['guest', 'stale', 'contributor', 'malformed']) {
            const expected = ['guest', 'stale'].includes(role) ? 401 : 403;
            for (const result of [
              await update({}, 41, { role }),
              await request('/datasetcatalog/item/41/edit', undefined, { role }),
            ]) {
              assert.equal(result.status, expected);
              assert.equal(result.headers.get('cache-control'), 'no-store');
            }
          }
          for (const headers of [
            { Origin: 'https://evil.test' },
            { 'X-SPLICE-CSRF': '' },
            { 'Content-Type': 'text/plain' },
            { 'Sec-Fetch-Site': 'cross-site' },
          ])
            assert.equal((await update({}, 41, { headers })).status, 403);
        },
      );
      for (const stage of ['load', 'rollback', 'deadlock'])
        await t.test(`${stage} failure rolls back without exposing database details`, async () => {
          await reset();
          const before = await current();
          failure = stage;
          const result = await update({ title: 'Never persist' });
          assert.equal(result.status, stage === 'deadlock' ? 409 : 500);
          assert.equal(result.data.saved, undefined);
          assert.doesNotMatch(result.raw, /PRIVATE_DATABASE|Private SQL|PRIVATE_TOOL/);
          assert.deepEqual(await current(), before);
          failure = null;
          await db.getRepository(dataset_catalog).update(41, { publisher: 'Locks released' });
        });
      await t.test('lost commit acknowledgement never replays a save or claims success', async () => {
        await reset();
        let calls = 0;
        AppDataSource.transaction = async (work) => {
          calls++;
          await db.transaction(work);
          throw new Error('Lost acknowledgement');
        };
        const result = await update({ title: 'Committed but unconfirmed' });
        assert.equal(result.status, 500);
        assert.equal(result.data.success, false);
        assert.equal(calls, 1);
        assert.equal((await current()).title, 'Committed but unconfirmed');
      });
      await t.test('concurrent writer changes are read after its lock and preserved by a partial patch', async () => {
        await reset();
        const writer = db.createQueryRunner();
        await writer.connect();
        await writer.startTransaction();
        const started = deferred();
        let pending;
        try {
          await writer.manager.getRepository(dataset_catalog).update(41, { description: 'Concurrent description' });
          AppDataSource.transaction = (work) =>
            db.transaction(async (manager) => {
              const [{ id }] = await manager.query('SELECT CONNECTION_ID() AS id');
              started.resolve(id);
              return work(manager);
            });
          pending = update({ title: 'Patched name' });
          await waitForBlocked(await started.promise);
          await writer.commitTransaction();
          assert.equal((await pending).status, 200);
          assert.equal((await current()).description, 'Concurrent description');
          assert.equal((await current()).id, 41);
        } finally {
          if (writer.isTransactionActive) await writer.rollbackTransaction();
          await writer.release();
          if (pending) await pending;
        }
      });
      await t.test('independent administrators serialize disjoint patches without overwriting each other', async () => {
        await reset();
        const results = await Promise.all([
          update({ title: 'Administrator one' }),
          update({ publisher: 'Administrator two' }),
        ]);
        assert.deepEqual(
          results.map((result) => result.status),
          [200, 200],
        );
        assert.equal((await current()).title, 'Administrator one');
        assert.equal((await current()).publisher, 'Administrator two');
      });
      await t.test('deletion committed before editing prevents resurrection', async () => {
        await reset();
        const writer = db.createQueryRunner();
        await writer.connect();
        await writer.startTransaction();
        const started = deferred();
        let pending;
        try {
          await writer.manager.getRepository(dataset_catalog).delete(41);
          AppDataSource.transaction = (work) =>
            db.transaction(async (manager) => {
              const [{ id }] = await manager.query('SELECT CONNECTION_ID() AS id');
              started.resolve(id);
              return work(manager);
            });
          pending = update({ title: 'No resurrection' });
          await waitForBlocked(await started.promise);
          await writer.commitTransaction();
          assert.equal((await pending).status, 404);
          assert.equal(await current(), null);
        } finally {
          if (writer.isTransactionActive) await writer.rollbackTransaction();
          await writer.release();
          if (pending) await pending;
        }
      });
      await t.test('individual deletion waits for editing commit and keeps its existing contract', async () => {
        await reset();
        const ready = deferred(),
          release = deferred(),
          deleteStarted = deferred();
        let calls = 0;
        AppDataSource.transaction = (work) =>
          db.transaction(async (manager) => {
            calls++;
            const ordinal = calls;
            const [{ id }] = await manager.query('SELECT CONNECTION_ID() AS id');
            if (ordinal === 2) deleteStarted.resolve(id);
            const result = await work(manager);
            if (ordinal === 1) {
              ready.resolve();
              await release.promise;
            }
            return result;
          });
        const pending = update({ title: 'Saved before deletion' });
        await ready.promise;
        const deletion = request('/datasetcatalog/41', {});
        try {
          await waitForBlocked(await deleteStarted.promise);
        } finally {
          release.resolve();
        }
        assert.equal((await pending).status, 200);
        const removed = await deletion;
        assert.equal(removed.status, 200);
        assert.equal(removed.data.deleted, true);
        assert.equal(await current(), null);
      });
      await t.test(
        'editing invalidates an earlier bulk deletion preview without changing deletion contracts',
        async () => {
          await reset();
          const plan = await request('/datasetcatalog/bulk-delete/preview', { scope: 'selected', ids: [41] });
          assert.equal(plan.status, 200);
          assert.equal((await update({ publisher: 'MIT' })).status, 200);
          const deletion = await request('/datasetcatalog/bulk-delete/execute', {
            confirmationToken: plan.data.confirmationToken,
          });
          assert.equal(deletion.status, 409);
          assert.equal(await db.getRepository(dataset_catalog).count(), 2);
          assert.equal((await current()).publisher, 'MIT');
        },
      );
      await t.test('real lock timeout is rolled back and not automatically retried', async () => {
        await reset();
        const writer = db.createQueryRunner();
        await writer.connect();
        await writer.startTransaction();
        let calls = 0;
        try {
          await writer.manager
            .getRepository(dataset_catalog)
            .findOne({ where: { id: 41 }, lock: { mode: 'pessimistic_write' } });
          AppDataSource.transaction = (work) =>
            db.transaction(async (manager) => {
              calls++;
              await manager.query('SET SESSION innodb_lock_wait_timeout = 1');
              try {
                return await work(manager);
              } finally {
                await manager.query('SET SESSION innodb_lock_wait_timeout = 50');
              }
            });
          const result = await update({ title: 'No automatic retry' });
          assert.equal(result.status, 409);
          assert.equal(calls, 1);
        } finally {
          await writer.rollbackTransaction();
          await writer.release();
        }
        assert.equal((await current()).title, 'Dataset 41');
      });

      await t.test(
        'shared browser editor: visibility, validation, safe navigation, save/cancel and uncertain outcomes',
        {
          skip:
            !existsSync(chrome) || !existsSync(cache + '/bootstrap.min.css')
              ? 'Requires Chrome and cached Bootstrap'
              : false,
        },
        async (b) => {
          browser = await puppeteer.launch({ executablePath: chrome, headless: true });
          const page = await browser.newPage();
          const errors = [];
          page.on('pageerror', (error) => errors.push(error.message));
          let accept = false;
          let networkFailure = false,
            networkAttempts = 0;
          const dialogs = [];
          page.on('dialog', async (dialog) => {
            dialogs.push(dialog.message());
            await (accept ? dialog.accept() : dialog.dismiss());
          });
          await page.setRequestInterception(true);
          page.on('request', (req) => {
            if (networkFailure && req.method() === 'POST' && req.url().endsWith('/update')) {
              networkAttempts++;
              return req.abort('failed');
            }
            if (req.url().startsWith(base)) return req.continue();
            const name = req.url().includes('/css/bootstrap.min.css')
              ? 'bootstrap.min.css'
              : req.url().includes('/js/bootstrap.bundle.min.js')
                ? 'bootstrap.bundle.min.js'
                : null;
            if (!name) return req.abort();
            return req.respond({
              status: 200,
              contentType: name.endsWith('.css') ? 'text/css' : 'application/javascript',
              headers: {
                'access-control-allow-origin': '*',
                'access-control-allow-headers': 'x-fixture-role',
                'access-control-allow-methods': 'GET, OPTIONS',
              },
              body: readFileSync(cache + '/' + name),
            });
          });
          const open = async (path = '/datasetcatalog/item/41/edit', role = 'admin', width = 1440) => {
            await page.setExtraHTTPHeaders({ 'x-fixture-role': role });
            await page.setViewport({ width, height: 950 });
            await page.goto(base + path, { waitUntil: 'load' });
            if (path.includes('/edit') && role === 'admin')
              await page.waitForFunction(() => !document.getElementById('catalogEditSave').disabled);
          };
          const fill = async (name, value) =>
            page.$eval(
              '#edit-' + name,
              (node, value) => {
                node.value = value;
                node.dispatchEvent(new Event('input', { bubbles: true }));
              },
              value,
            );
          await b.test(
            'admin controls and the shared editor match the SLC structure without search controls',
            async () => {
              await reset();
              for (const role of ['guest', 'contributor']) {
                await open('/datasetcatalog', role);
                assert.equal(await page.$('.catalog-row-edit'), null);
                await open('/datasetcatalog/item/41', role);
                assert.equal(await page.$('.catalog-item-edit'), null);
              }
              await open('/datasetcatalog');
              await page.click('tbody .catalog-row-actions-toggle');
              assert.deepEqual(
                await page.$$eval('tbody .dropdown-menu.show .dropdown-item', (nodes) =>
                  nodes.map((node) => node.textContent.trim()),
                ),
                ['View', 'Edit', 'Delete'],
              );
              await page.click('tbody .dropdown-menu.show .catalog-row-edit');
              await page.waitForSelector('#catalogEditForm');
              assert.equal(await page.$eval('#edit-title', (node) => node.value), 'Dataset 41');
              assert.equal(await page.$eval('#edit-data_type', (node) => node.value), ' Programming; surveys ');
              assert.equal(await page.$('#catalogEditRetry'), null);
              assert.doesNotMatch(await page.content(), /PRIVATE_TOOL|lti_credentials|searchSynced/);
              assert.equal(updates.length, 0);
              assert.deepEqual(usage, []);
              await page.screenshot({ path: '/tmp/splice-dataset-editor-desktop.png', fullPage: true });
              await page.setViewport({ width: 390, height: 844 });
              assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
              await page.screenshot({ path: '/tmp/splice-dataset-editor-mobile.png', fullPage: true });
            },
          );
          await b.test('changed-only saves succeed without searchSynced and return to catalog and detail', async () => {
            await reset();
            await open(
              '/datasetcatalog/item/41/edit?returnTo=' + encodeURIComponent('/datasetcatalog?source=edit#records'),
            );
            await fill('title', ' Updated from browser ');
            await page.click('#catalogEditSave');
            await page.waitForFunction(() => location.pathname === '/datasetcatalog');
            assert.equal(new URL(page.url()).searchParams.get('source'), 'edit');
            assert.equal(new URL(page.url()).hash, '#records');
            assert.deepEqual(updates[0].body, { title: ' Updated from browser ' });
            assert.equal(updates[0].csrf, '1');
            assert.equal((await current()).title, ' Updated from browser ');
            assert.equal((await current()).data_type, ' Programming; surveys ');
            assert.equal((await current()).id, 41);
            await open('/datasetcatalog/item/41');
            await page.click('.catalog-item-edit');
            await page.waitForSelector('#catalogEditForm');
            assert.equal(
              await page.$eval('#catalogEditCancel', (node) => new URL(node.href).pathname),
              '/datasetcatalog/item/41',
            );
            await fill('publisher', 'MIT');
            await page.click('#catalogEditSave');
            await page.waitForFunction(() => location.pathname === '/datasetcatalog/item/41');
            assert.deepEqual(usage, []);
          });
          await b.test('unchanged browser saves do not normalize nulls, JSON formatting or legacy dates', async () => {
            await reset();
            await db.query('UPDATE dataset_catalog SET data_collection_start_date=? WHERE id=41', ['Spring 2015']);
            const before = await current();
            await open();
            await page.click('#catalogEditSave');
            await page.waitForFunction(() => location.pathname === '/datasetcatalog');
            assert.deepEqual(updates[0].body, {});
            assert.deepEqual(await current(), before);
          });
          await b.test(
            'structured controls validate in place, retain dirty warnings, and submit JSON strings only',
            async () => {
              await reset();
              await open();
              await fill('keywords', '[broken');
              await page.click('#catalogEditSave');
              await page.waitForSelector('#edit-keywords.is-invalid');
              assert.equal((await current()).keywords, fixture(41).keywords);
              await fill('keywords', '["CSV, JSON", "new value"]');
              await fill('contributors', '[{"displayName":"Browser Author"}]');
              await page.click('#catalogEditSave');
              await page.waitForFunction(() => location.pathname === '/datasetcatalog');
              assert.deepEqual(JSON.parse((await current()).keywords), ['CSV, JSON', 'new value']);
              assert.deepEqual(JSON.parse((await current()).contributors), [{ displayName: 'Browser Author' }]);
              assert.deepEqual(Object.keys(updates[1].body).sort(), ['contributors', 'keywords']);
              assert.equal(typeof updates[1].body.keywords, 'string');
              await db.query('UPDATE dataset_catalog SET contributors=? WHERE id=41', ['[broken']);
              await open();
              assert.equal(await page.$eval('#edit-contributors', (n) => n.disabled && !n.hasAttribute('name')), true);
            },
          );
          await b.test('field-level validation preserves values and Cancel/unsaved warnings never write', async () => {
            await reset();
            await open();
            await fill('resource_url', 'javascript:alert(1)');
            await page.click('#catalogEditSave');
            await page.waitForSelector('#edit-resource_url.is-invalid');
            assert.equal(await page.evaluate(() => document.activeElement.id), 'edit-resource_url');
            assert.equal(await page.$eval('#edit-resource_url', (node) => node.value), 'javascript:alert(1)');
            assert.equal((await current()).resource_url, fixture(41).resource_url);
            const count = updates.length;
            await page.click('#catalogEditCancel');
            assert.ok(dialogs.at(-1).includes('unsaved'));
            assert.ok(page.url().includes('/edit'));
            accept = true;
            await page.click('#catalogEditCancel');
            await page.waitForFunction(() => location.pathname === '/datasetcatalog');
            accept = false;
            assert.equal(updates.length, count);
            await open('/datasetcatalog/item/41/edit?returnTo=' + encodeURIComponent('https://evil.test'));
            assert.equal(
              await page.$eval('#catalogEditCancel', (node) => new URL(node.href).pathname),
              '/datasetcatalog',
            );
          });
          await b.test('duplicate submissions are blocked until commit', async () => {
            await reset();
            await open();
            const ready = deferred(),
              release = deferred();
            AppDataSource.transaction = (work) =>
              db.transaction(async (manager) => {
                const result = await work(manager);
                ready.resolve();
                await release.promise;
                return result;
              });
            await fill('publisher', 'MIT');
            await page.click('#catalogEditSave');
            await ready.promise;
            await page.evaluate(() => document.getElementById('catalogEditForm').requestSubmit());
            assert.equal(updates.length, 1);
            assert.equal(await page.$eval('#catalogEditFields', (node) => node.disabled), true);
            release.resolve();
            await page.waitForFunction(() => location.pathname === '/datasetcatalog');
          });
          await b.test(
            'database failures and deleted records disable stale resubmission without exposing data',
            async () => {
              await reset();
              await open();
              failure = 'rollback';
              await fill('publisher', 'MIT');
              await page.click('#catalogEditSave');
              await page.waitForFunction(() => document.getElementById('catalogEditFeedback').hidden === false);
              assert.equal(await page.$eval('#catalogEditSave', (node) => node.disabled), true);
              assert.equal(await page.$eval('#edit-publisher', (node) => node.value), 'MIT');
              assert.equal((await current()).publisher, null);
              assert.equal(updates.length, 1);
              accept = true;
              await reset();
              await open();
              accept = false;
              await db.getRepository(dataset_catalog).delete(41);
              await fill('title', 'Deleted row');
              await page.click('#catalogEditSave');
              await page.waitForFunction(() => document.getElementById('catalogEditSave').disabled);
              assert.equal(await current(), null);
            },
          );
          await b.test(
            'uncertain network outcome preserves values, warns before leaving and never resubmits',
            async () => {
              await reset();
              accept = true;
              await open();
              accept = false;
              networkFailure = true;
              await fill('title', 'Uncertain edit');
              await page.click('#catalogEditSave');
              await page.waitForFunction(
                () =>
                  document.getElementById('catalogEditFeedbackHeading').textContent === 'Update could not be confirmed',
              );
              assert.equal(await page.$eval('#edit-title', (node) => node.value), 'Uncertain edit');
              assert.equal(await page.$eval('#catalogEditSave', (node) => node.disabled), true);
              await page.evaluate(() => document.getElementById('catalogEditForm').requestSubmit());
              assert.equal(networkAttempts, 1);
              assert.equal(updates.length, 0);
              assert.equal(
                await page.evaluate(() => {
                  const event = new Event('beforeunload', { cancelable: true });
                  window.dispatchEvent(event);
                  return event.defaultPrevented;
                }),
                true,
              );
              networkFailure = false;
            },
          );
          await b.test('literal metadata stays safe in inputs, titles and public output', async () => {
            await reset();
            await db.getRepository(dataset_catalog).update(41, {
              title: '<img src=x onerror=window.editorXSS=1>',
              description: '</textarea><script>window.editorXSS=2</script>',
            });
            accept = true;
            await open();
            accept = false;
            assert.equal(await page.evaluate(() => window.editorXSS), undefined);
            assert.equal(await page.$('main img'), null);
            assert.doesNotMatch(await page.content(), /PRIVATE_TOOL/);
          });
          assert.deepEqual(errors, []);
          await page.close();
          await browser.close();
          browser = null;
        },
      );
      assert.deepEqual(await snapshot(), protectedBefore);
      assert.deepEqual(searchCalls, []);
    } finally {
      if (browser) await browser.close();
      Object.assign(AppDataSource, originals);
      for (const [key, value] of searchOriginals) meilisearchService[key] = value;
      if (originalURL === undefined) delete process.env.baseURL;
      else process.env.baseURL = originalURL;
      if (server)
        await new Promise((done) => {
          server.close(done);
          server.closeAllConnections();
        });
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
