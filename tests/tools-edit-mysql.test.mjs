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
import toolsRoutes from '../src/routes/toolsCatalog.ts';
import apiRoutes from '../src/routes/api.ts';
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
  catalog_type: 'SLCToolsCatalog',
  platform_name: `Tool ${id}`,
  url: 'https://fixture.test/tool',
  description: 'Computing education tool',
  license: null,
  interface: ' LTI, xAPI ',
  contact_email: null,
  lti_credentials: credential,
});
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test(
  'Tools editing: actual MySQL transactions, security, confidentiality and shared browser editor',
  {
    skip:
      process.env.TOOLS_EDIT_TEST_MYSQL !== 'disposable'
        ? 'Requires an explicitly opted-in disposable MySQL instance'
        : false,
    timeout: 120000,
  },
  async (t) => {
    const port = Number(process.env.TOOLS_EDIT_TEST_MYSQL_PORT);
    assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535 && port !== 3306);
    const schema = 'splice_tools_edit_' + randomBytes(8).toString('hex');
    const config = {
      host: '127.0.0.1',
      port,
      user: 'root',
      password: process.env.TOOLS_EDIT_TEST_MYSQL_PASSWORD || 'phase2b-disposable-only',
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
    const protectedTables = ['slc_item_catalog', 'dataset_catalog', 'usage_events', 'historical_usage'];
    let protectedBefore;
    const snapshot = async () =>
      JSON.parse(
        JSON.stringify(
          await Promise.all(protectedTables.map((table) => db.query(`SELECT * FROM ${table} ORDER BY id`))),
        ),
      );
    const current = () => db.getRepository(slc_tools_catalog).findOneBy({ id: 41 });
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
    const update = (body, id = 41, options) => request(`/toolcatalog/item/${id}/update`, body, options);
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
      await db.getRepository(slc_tools_catalog).clear();
      await db.getRepository(slc_tools_catalog).save([fixture(41), fixture(42)]);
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
      AppDataSource.initialize = AppDataSource.createQueryRunner = () => {
        throw new Error('Application database access forbidden');
      };
      AppDataSource.getRepository = (model) => {
        assert.equal(model, slc_tools_catalog, 'Only the Tools repository may be used');
        return db.getRepository(model);
      };
      for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(meilisearchService))) {
        if (key === 'constructor' || typeof meilisearchService[key] !== 'function') continue;
        searchOriginals.set(key, meilisearchService[key]);
        meilisearchService[key] = async () => {
          searchCalls.push(key);
          throw new Error('Tools must never access Meilisearch');
        };
      }
      await db
        .getRepository(slc_item_catalog)
        .save(
          { id: 41, catalog_type: 'SLCItem', persistentID: 'urn:protected', title: 'Protected content' },
          { listeners: false },
        );
      await db.getRepository(dataset_catalog).save({ id: 41, title: 'Protected dataset' });
      await db
        .getRepository(UsageEvent)
        .save({ catalogType: 'TOOL', eventType: 'ENTRY_CLICK', itemPersistentID: '41', itemTitle: 'Historical tool' });
      await db.getRepository(HistoricalUsage).save({
        catalogType: 'TOOL',
        legacyCatalogId: 41,
        itemTitle: 'Historical tool',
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
      app.get('/toolcatalog', (req, res) => view.toolView(req, res));
      app.get('/toolcatalog/item/:id', (req, res) => view.toolItemView(req, res));
      app.use('/toolcatalog', toolsRoutes);
      app.use('/api', apiRoutes);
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

      await t.test(
        'successful patch round-trips all six fields and returns no raw entity or search state',
        async () => {
          await reset();
          const result = await update({
            platform_name: ' Updated Tool ',
            url: 'https://fixture.test/new?a=1#part',
            description: 'Updated description',
            license: 'MIT',
            interface: 'LTI, xAPI, SPLICE protocol',
            contact_email: 'editor@example.test',
          });
          assert.equal(result.status, 200);
          assert.equal(result.data.saved, true);
          assert.equal(result.data.id, 41);
          assert.equal(result.data.searchSynced, undefined);
          assert.deepEqual(Object.keys(result.data).sort(), ['changed', 'id', 'message', 'saved', 'success']);
          const row = await current();
          assert.equal(row.platform_name, 'Updated Tool');
          assert.equal(row.interface, 'LTI, xAPI, SPLICE protocol');
          assert.equal(row.contact_email, 'editor@example.test');
          assert.equal(row.lti_credentials, credential);
          assert.equal(row.catalog_type, 'SLCToolsCatalog');
          assert.equal((await update({})).data.changed, false);
          assert.equal((await update({ description: '😀'.repeat(255) })).status, 200);
          assert.equal((await current()).description, '😀'.repeat(255));
        },
      );
      await t.test(
        'unchanged legacy fields and nullable metadata survive unrelated corrections; optional clears work',
        async () => {
          await reset();
          await db
            .getRepository(slc_tools_catalog)
            .update(41, { url: 'legacy unsupported URL', platform_name: '', description: null });
          assert.equal((await update({ license: ' CC BY 4.0 ' })).status, 200);
          const row = await current();
          assert.equal(row.url, 'legacy unsupported URL');
          assert.equal(row.platform_name, '');
          assert.equal(row.description, null);
          assert.equal(row.contact_email, null);
          assert.equal(row.interface, ' LTI, xAPI ');
          assert.equal(row.lti_credentials, credential);
          assert.equal(
            (await update({ description: null, interface: '', contact_email: '', license: null })).status,
            200,
          );
          assert.equal((await current()).license, '');
        },
      );
      for (const [field, value] of [
        ['platform_name', ''],
        ['url', ''],
        ['description', {}],
        ['interface', ['LTI']],
        ['contact_email', 42],
        ['url', 'javascript:alert(1)'],
        ['url', '//evil.test'],
        ['url', 'https://name:secret@fixture.test/path'],
        ['url', '/resource'],
        ['url', 'https://fixture.test/\\evil'],
        ['license', 'data:text/html,test'],
        ['contact_email', 'bad\nemail'],
        ...['platform_name', 'url', 'description', 'license', 'interface', 'contact_email'].map((field) => [
          field,
          'x'.repeat(256),
        ]),
      ]) {
        await t.test(`invalid ${field}: ${JSON.stringify(value).slice(0, 45)} is rejected atomically`, async () => {
          await reset();
          const before = await current();
          const result = await update({ platform_name: 'Should not save', [field]: value });
          assert.equal(result.status, 422);
          assert.ok(result.data.errors[field]);
          assert.deepEqual(await current(), before);
          assert.doesNotMatch(result.raw, /PRIVATE_TOOL/);
        });
      }
      await t.test('unknown, identity, credential and prototype fields are rejected before database work', async () => {
        await reset();
        for (const body of [
          { id: 42 },
          { catalog_type: 'DatasetCatalog' },
          { lti_credentials: 'NEW_PRIVATE_VALUE' },
          { title: 'Not a Tools column' },
          { interface: { type: 'LTI' } },
          JSON.parse('{"__proto__":{"admin":true}}'),
        ]) {
          const count = transactions;
          const result = await update(body);
          assert.equal(result.status, body.interface ? 422 : 400);
          if (!body.interface) assert.equal(transactions, count);
          assert.equal((await current()).lti_credentials, credential);
          assert.doesNotMatch(result.raw, /NEW_PRIVATE_VALUE|PRIVATE_TOOL/);
        }
      });
      await t.test('editor, detail, list and ordinary API exclude credentials and raw metadata', async () => {
        await reset();
        for (const path of ['/toolcatalog/item/41/edit', '/toolcatalog/item/41', '/toolcatalog', '/api/tools']) {
          const result = await request(path);
          assert.equal(result.status, 200);
          assert.doesNotMatch(result.raw, /PRIVATE_TOOL|lti_credentials/);
        }
        const editor = await request('/toolcatalog/item/41/edit');
        assert.equal(editor.headers.get('cache-control'), 'no-store');
        assert.doesNotMatch(editor.raw, /Retry Search Sync|data-list-field|edit-catalog_type|edit-id/);
        assert.deepEqual(
          (await request('/api/tools')).data.results.map((row) => row.platform_name),
          ['Tool 41', 'Tool 42'],
        );
      });
      await t.test('safe return paths allow only Tools collections and positive numeric details', async () => {
        await reset();
        for (const path of ['/toolcatalog?source=review#records', '/toolcatalog/item/41#resource']) {
          assert.equal(catalogReturnPath(path, 'tools'), path);
          const page = await request('/toolcatalog/item/41/edit?returnTo=' + encodeURIComponent(path));
          assert.match(page.raw, new RegExp('href="' + path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"'));
        }
        for (const path of [
          'https://evil.test',
          '//evil.test',
          '/admin',
          '/datasetcatalog',
          '/catalog',
          '/toolcatalog/item/0',
          '/toolcatalog/item/9007199254740992',
          '/toolcatalog/item/41/edit',
          '/toolcatalog\\evil',
          '/toolcatalog\n',
        ])
          assert.equal(catalogReturnPath(path, 'tools'), '/toolcatalog');
        assert.equal(catalogReturnPath('/toolcatalog'), '/catalog', 'SLC navigation policy stays scoped to SLC');
      });
      await t.test('invalid/missing IDs, authentication, roles and CSRF fail closed', async () => {
        await reset();
        for (const id of ['0', '-1', '1.2', '1e2', '9007199254740992', 'bad']) {
          assert.equal((await update({}, id)).status, 400);
          assert.equal((await request(`/toolcatalog/item/${id}/edit`)).status, 400);
        }
        assert.equal((await update({}, 999)).status, 404);
        assert.equal((await request('/toolcatalog/item/999/edit')).status, 404);
        for (const role of ['guest', 'stale', 'contributor', 'malformed']) {
          const expected = ['guest', 'stale'].includes(role) ? 401 : 403;
          assert.equal((await update({}, 41, { role })).status, expected);
          assert.equal((await request('/toolcatalog/item/41/edit', undefined, { role })).status, expected);
        }
        for (const headers of [
          { Origin: 'https://evil.test' },
          { 'X-SPLICE-CSRF': '' },
          { 'Content-Type': 'text/plain' },
          { 'Sec-Fetch-Site': 'cross-site' },
        ])
          assert.equal((await update({}, 41, { headers })).status, 403);
      });
      for (const stage of ['load', 'rollback', 'deadlock']) {
        await t.test(`${stage} database failure preserves the row, credentials and transaction atomicity`, async () => {
          await reset();
          const before = await current();
          failure = stage;
          const result = await update({ platform_name: 'Never persist' });
          assert.equal(result.status, stage === 'deadlock' ? 409 : 500);
          assert.equal(result.data.saved, undefined);
          assert.doesNotMatch(result.raw, /PRIVATE_DATABASE|Private SQL|PRIVATE_TOOL/);
          assert.deepEqual(await current(), before);
          failure = null;
          await db.getRepository(slc_tools_catalog).update(41, { license: 'Locks released' });
        });
      }
      await t.test('lost commit acknowledgement never replays a save or claims success', async () => {
        await reset();
        let calls = 0;
        AppDataSource.transaction = async (work) => {
          calls++;
          await db.transaction(work);
          throw new Error('Lost acknowledgement');
        };
        const result = await update({ platform_name: 'Committed but unconfirmed' });
        assert.equal(result.status, 500);
        assert.equal(result.data.success, false);
        assert.equal(calls, 1);
        assert.equal((await current()).platform_name, 'Committed but unconfirmed');
      });
      await t.test('concurrent writer changes are read after its lock and preserved by a partial patch', async () => {
        await reset();
        const writer = db.createQueryRunner();
        await writer.connect();
        await writer.startTransaction();
        const started = deferred();
        let pending;
        try {
          await writer.manager.getRepository(slc_tools_catalog).update(41, { description: 'Concurrent description' });
          AppDataSource.transaction = (work) =>
            db.transaction(async (manager) => {
              const [{ id }] = await manager.query('SELECT CONNECTION_ID() AS id');
              started.resolve(id);
              return work(manager);
            });
          pending = update({ platform_name: 'Patched name' });
          await waitForBlocked(await started.promise);
          await writer.commitTransaction();
          assert.equal((await pending).status, 200);
          assert.equal((await current()).description, 'Concurrent description');
          assert.equal((await current()).lti_credentials, credential);
        } finally {
          if (writer.isTransactionActive) await writer.rollbackTransaction();
          await writer.release();
          if (pending) await pending;
        }
      });
      await t.test('independent administrators serialize disjoint patches without overwriting each other', async () => {
        await reset();
        const results = await Promise.all([
          update({ platform_name: 'Administrator one' }),
          update({ license: 'Administrator two' }),
        ]);
        assert.deepEqual(
          results.map((result) => result.status),
          [200, 200],
        );
        assert.equal((await current()).platform_name, 'Administrator one');
        assert.equal((await current()).license, 'Administrator two');
      });
      await t.test('deletion committed before editing prevents resurrection', async () => {
        await reset();
        const writer = db.createQueryRunner();
        await writer.connect();
        await writer.startTransaction();
        const started = deferred();
        let pending;
        try {
          await writer.manager.getRepository(slc_tools_catalog).delete(41);
          AppDataSource.transaction = (work) =>
            db.transaction(async (manager) => {
              const [{ id }] = await manager.query('SELECT CONNECTION_ID() AS id');
              started.resolve(id);
              return work(manager);
            });
          pending = update({ platform_name: 'No resurrection' });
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
        const pending = update({ platform_name: 'Saved before deletion' });
        await ready.promise;
        const deletion = request('/toolcatalog/41', {});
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
          const plan = await request('/toolcatalog/bulk-delete/preview', { scope: 'selected', ids: [41] });
          assert.equal(plan.status, 200);
          assert.equal((await update({ license: 'MIT' })).status, 200);
          const deletion = await request('/toolcatalog/bulk-delete/execute', {
            confirmationToken: plan.data.confirmationToken,
          });
          assert.equal(deletion.status, 409);
          assert.equal(await db.getRepository(slc_tools_catalog).count(), 2);
          assert.equal((await current()).license, 'MIT');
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
            .getRepository(slc_tools_catalog)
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
          const result = await update({ platform_name: 'No automatic retry' });
          assert.equal(result.status, 409);
          assert.equal(calls, 1);
        } finally {
          await writer.rollbackTransaction();
          await writer.release();
        }
        assert.equal((await current()).platform_name, 'Tool 41');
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
          const open = async (path = '/toolcatalog/item/41/edit', role = 'admin', width = 1440) => {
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
            'admin controls and the shared editor match the SLC structure without credential or search controls',
            async () => {
              await reset();
              for (const role of ['guest', 'contributor']) {
                await open('/toolcatalog', role);
                assert.equal(await page.$('.catalog-row-edit'), null);
                await open('/toolcatalog/item/41', role);
                assert.equal(await page.$('.catalog-item-edit'), null);
              }
              await open('/toolcatalog');
              await page.click('tbody .catalog-row-actions-toggle');
              assert.deepEqual(
                await page.$$eval('tbody .dropdown-menu.show .dropdown-item', (nodes) =>
                  nodes.map((node) => node.textContent.trim()),
                ),
                ['View', 'Edit', 'Delete'],
              );
              await page.click('tbody .dropdown-menu.show .catalog-row-edit');
              await page.waitForSelector('#catalogEditForm');
              assert.equal(await page.$eval('#edit-platform_name', (node) => node.value), 'Tool 41');
              assert.equal(await page.$eval('#edit-interface', (node) => node.value), ' LTI, xAPI ');
              assert.equal(await page.$('#catalogEditRetry'), null);
              assert.doesNotMatch(await page.content(), /PRIVATE_TOOL|lti_credentials|searchSynced/);
              assert.equal(updates.length, 0);
              assert.deepEqual(usage, []);
              await page.screenshot({ path: '/tmp/splice-tools-editor-desktop.png', fullPage: true });
              await page.setViewport({ width: 390, height: 844 });
              assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
              await page.screenshot({ path: '/tmp/splice-tools-editor-mobile.png', fullPage: true });
            },
          );
          await b.test('changed-only saves succeed without searchSynced and return to catalog and detail', async () => {
            await reset();
            await open('/toolcatalog/item/41/edit?returnTo=' + encodeURIComponent('/toolcatalog?source=edit#records'));
            await fill('platform_name', ' Updated from browser ');
            await page.click('#catalogEditSave');
            await page.waitForFunction(() => location.pathname === '/toolcatalog');
            assert.equal(new URL(page.url()).searchParams.get('source'), 'edit');
            assert.equal(new URL(page.url()).hash, '#records');
            assert.deepEqual(updates[0].body, { platform_name: ' Updated from browser ' });
            assert.equal(updates[0].csrf, '1');
            assert.equal((await current()).platform_name, 'Updated from browser');
            assert.equal((await current()).interface, ' LTI, xAPI ');
            assert.equal((await current()).lti_credentials, credential);
            await open('/toolcatalog/item/41');
            await page.click('.catalog-item-edit');
            await page.waitForSelector('#catalogEditForm');
            assert.equal(
              await page.$eval('#catalogEditCancel', (node) => new URL(node.href).pathname),
              '/toolcatalog/item/41',
            );
            await fill('license', 'MIT');
            await page.click('#catalogEditSave');
            await page.waitForFunction(() => location.pathname === '/toolcatalog/item/41');
            assert.deepEqual(usage, []);
          });
          await b.test('field-level validation preserves values and Cancel/unsaved warnings never write', async () => {
            await reset();
            await open();
            await fill('url', 'javascript:alert(1)');
            await page.click('#catalogEditSave');
            await page.waitForSelector('#edit-url.is-invalid');
            assert.equal(await page.evaluate(() => document.activeElement.id), 'edit-url');
            assert.equal(await page.$eval('#edit-url', (node) => node.value), 'javascript:alert(1)');
            assert.equal((await current()).url, fixture(41).url);
            const count = updates.length;
            await page.click('#catalogEditCancel');
            assert.ok(dialogs.at(-1).includes('unsaved'));
            assert.ok(page.url().includes('/edit'));
            accept = true;
            await page.click('#catalogEditCancel');
            await page.waitForFunction(() => location.pathname === '/toolcatalog');
            accept = false;
            assert.equal(updates.length, count);
            await open('/toolcatalog/item/41/edit?returnTo=' + encodeURIComponent('https://evil.test'));
            assert.equal(await page.$eval('#catalogEditCancel', (node) => new URL(node.href).pathname), '/toolcatalog');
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
            await fill('license', 'MIT');
            await page.click('#catalogEditSave');
            await ready.promise;
            await page.evaluate(() => document.getElementById('catalogEditForm').requestSubmit());
            assert.equal(updates.length, 1);
            assert.equal(await page.$eval('#catalogEditFields', (node) => node.disabled), true);
            release.resolve();
            await page.waitForFunction(() => location.pathname === '/toolcatalog');
          });
          await b.test(
            'database failures and deleted records disable stale resubmission without exposing data',
            async () => {
              await reset();
              await open();
              failure = 'rollback';
              await fill('license', 'MIT');
              await page.click('#catalogEditSave');
              await page.waitForFunction(() => document.getElementById('catalogEditFeedback').hidden === false);
              assert.equal(await page.$eval('#catalogEditSave', (node) => node.disabled), true);
              assert.equal(await page.$eval('#edit-license', (node) => node.value), 'MIT');
              assert.equal((await current()).license, null);
              assert.equal(updates.length, 1);
              accept = true;
              await reset();
              await open();
              accept = false;
              await db.getRepository(slc_tools_catalog).delete(41);
              await fill('platform_name', 'Deleted row');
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
              await fill('platform_name', 'Uncertain edit');
              await page.click('#catalogEditSave');
              await page.waitForFunction(
                () =>
                  document.getElementById('catalogEditFeedbackHeading').textContent === 'Update could not be confirmed',
              );
              assert.equal(await page.$eval('#edit-platform_name', (node) => node.value), 'Uncertain edit');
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
            await db.getRepository(slc_tools_catalog).update(41, {
              platform_name: '<img src=x onerror=window.editorXSS=1>',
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
