import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import puppeteer from 'puppeteer';
import catalogRoutes from '../src/routes/catalog.ts';
import searchRoutes from '../src/routes/search.ts';
import { hasRole } from '../src/middleware/middleware.ts';
import { safeCatalogURL } from '../src/utils/catalogRendering.ts';
import { SearchController } from '../src/controllers/SearchController.ts';
import { AppDataSource } from '../src/db/data-source.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { meilisearchService } from '../src/services/MeilisearchService.ts';

// All catalog records, search hits and update responses are disposable fixtures.
// Import no application startup and prohibit real database/search connections.
const original = {
  repository: AppDataSource.getRepository,
  initialize: AppDataSource.initialize,
  queryRunner: AppDataSource.createQueryRunner,
  search: meilisearchService.search,
};
const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const bootstrapCache = resolve('node_modules/.cache/usage-dashboard');
let server, base, rows, queries, attempts, usage, mode, held, pending, loadFailure, collectionReads;
const fixture = (id) => ({
  id,
  persistentID: 'INTERNAL_REFERENCE_' + id,
  catalog_type: 'SLCItem',
  secret: 'DO_NOT_RENDER_THIS',
  title: `Traversal exercise ${id}`,
  platform_name: 'OpenDSA',
  description: 'Traversal practice.\nChoose nodes in order.',
  iframe_url: 'https://fixture.test/exercise',
  license: 'CC BY 4.0',
  author: ['First author', 'Second author'],
  institution: ['Virginia Tech'],
  keywords: ['Trees'],
  features: ['Practice'],
  natural_language: ['English'],
  programming_language: ['Java'],
  protocol: ['SPLICE'],
  protocol_url: ['https://fixture.test/protocol'],
});

before(async () => {
  AppDataSource.initialize = async () => {
    throw new Error('Real DB access forbidden');
  };
  AppDataSource.createQueryRunner = () => {
    throw new Error('Real DB access forbidden');
  };
  AppDataSource.getRepository = (model) => {
    assert.equal(model, slc_item_catalog);
    return {
      async findOneBy(where) {
        queries.push(where);
        if (loadFailure) throw new Error('Private database details');
        return rows.get(where.id) || null;
      },
      async find() {
        collectionReads++;
        return [...rows.values()];
      },
    };
  };
  meilisearchService.search = async () => [...rows.values()];
  const app = express();
  app.use(express.json());
  app.set('views', resolve('src/views'));
  app.set('view engine', 'ejs');
  app.use((req, res, next) => {
    const role = req.get('x-fixture-role') || 'admin';
    const claim =
      role === 'malformed'
        ? 'not-an-admin'
        : role === 'string_admin'
          ? 'admin'
          : role === 'object'
            ? { admin: true }
            : [role === 'stale' ? 'admin' : role];
    req.oidc = {
      isAuthenticated: () => !['anonymous', 'stale'].includes(role),
      user: role === 'anonymous' ? undefined : { nickname: role, 'https://roles': claim },
    };
    Object.assign(res.locals, {
      user: req.oidc.isAuthenticated() ? req.oidc.user || null : null,
      isAdmin: hasRole(req, 'admin'),
      showLoginButton: false,
    });
    next();
  });
  app.post('/catalog/item/:id/update', (req, res) => {
    attempts.push({ id: req.params.id, payload: req.body, csrf: req.get('x-splice-csrf'), origin: req.get('origin') });
    assert.equal(req.get('x-splice-csrf'), '1');
    assert.equal(req.get('origin'), base);
    const respond = () => {
      const id = Number(req.params.id);
      if (mode === 'validation')
        return res.status(422).json({
          success: false,
          message: 'Check the highlighted metadata fields.',
          errors: { title: ['A usable title is required.'], keywords: ['Use at least one keyword.'] },
        });
      if (mode === 'error') return res.status(500).json({ success: false, message: 'Fixture database failure.' });
      if (mode === 'network') return res.destroy();
      if (mode === 'partial')
        return res.status(502).json({
          success: false,
          saved: true,
          id,
          searchSynced: false,
          retryable: true,
          message: 'Saved but indexing not confirmed.',
        });
      if (mode === 'deleted')
        return res.status(409).json({ success: false, saved: true, id, deleted: true, searchSynced: true });
      if (mode === 'persist') Object.assign(rows.get(id), req.body);
      return res.json({ success: true, saved: true, id: mode === 'mismatch' ? 43 : id, searchSynced: true });
    };
    if (held) pending = respond;
    else respond();
    server.emit('fixture:update');
  });
  const search = new SearchController();
  app.get('/catalog', (req, res) => search.searchCatalog(req, res));
  app.use('/search', searchRoutes);
  app.get('/about/', (req, res) => res.send('About fixture'));
  app.get('/ontology/tree', (req, res) => res.json({ tree: [{ label: 'Trees', children: [] }] }));
  app.post('/usage/:event', (req, res) => {
    usage.push(req.params.event);
    res.sendStatus(201);
  });
  app.get('/favicon.ico', (req, res) => res.sendStatus(204));
  app.get('/resource', (req, res) => res.send('Isolated iframe fixture'));
  app.use('/catalog', catalogRoutes);
  app.use(express.static(resolve('src/public')));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  collectionReads = 0;
  rows = new Map(Array.from({ length: 80 }, (_, index) => [index + 1, fixture(index + 1)]));
  queries = [];
  attempts = [];
  usage = [];
  mode = 'success';
  held = false;
  pending = null;
  loadFailure = false;
});
after(async () => {
  AppDataSource.getRepository = original.repository;
  AppDataSource.initialize = original.initialize;
  AppDataSource.createQueryRunner = original.queryRunner;
  meilisearchService.search = original.search;
  if (server) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

test('editor GET requires strict authenticated admin access and never caches rejected requests', async () => {
  for (const [role, expected] of [
    ['anonymous', 401],
    ['contributor', 403],
    ['malformed', 403],
    ['object', 403],
  ]) {
    const response = await fetch(base + '/catalog/item/42/edit', { headers: { 'x-fixture-role': role } });
    assert.equal(response.status, expected);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.deepEqual(queries, []);
});

test('editor GET validates numeric identifiers and handles missing records and database errors', async () => {
  for (const id of ['0', '-1', '1.5', '1e2', '9007199254740992', 'not-an-id']) {
    assert.equal((await fetch(`${base}/catalog/item/${id}/edit`)).status, 400);
  }
  assert.deepEqual(queries, []);
  assert.equal((await fetch(base + '/catalog/item/999/edit')).status, 404);
  loadFailure = true;
  const response = await fetch(base + '/catalog/item/42/edit');
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /Private database/);
});

test('editor GET prepopulates allowed properties, excludes internal data, and adds no usage events', async () => {
  const response = await fetch(base + '/catalog/item/42/edit');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const html = await response.text();
  assert.match(html, /Traversal exercise 42/);
  assert.match(html, /data-value="First author"/);
  assert.match(html, /action="\/catalog\/item\/42\/update"/);
  assert.doesNotMatch(html, /INTERNAL_REFERENCE|DO_NOT_RENDER_THIS|name="(?:id|persistentID|catalog_type)"/);
  assert.deepEqual(usage, []);
  assert.deepEqual(queries, [{ id: 42 }]);
  assert.equal(collectionReads, 0, 'editing one record must not fetch catalog filter choices');
});

test('return destinations accept catalog/detail state and reject external, malformed, cyclic and administrative paths', async () => {
  for (const path of ['/search?query=trees&features=Practice&page=3&itemsPerPage=10#results', '/catalog/item/42']) {
    const html = await (await fetch(base + '/catalog/item/42/edit?returnTo=' + encodeURIComponent(path))).text();
    assert.ok(html.includes(`href="${path.replaceAll('&', '&amp;')}"`));
  }
  for (const path of [
    'https://attacker.test',
    '//attacker.test',
    '/\\attacker.test',
    'javascript:alert(1)',
    '/admin',
    '/catalog/item/42/edit',
    '/catalog/item/0',
    '/catalog/item/9007199254740992',
    '/catalog\r\nLocation:evil',
  ]) {
    const html = await (await fetch(base + '/catalog/item/42/edit?returnTo=' + encodeURIComponent(path))).text();
    assert.match(html, /id="catalogEditCancel"[^>]+href="\/catalog"/);
  }
  const repeated = await (await fetch(base + '/catalog/item/42/edit?returnTo=/search&returnTo=//attacker.test')).text();
  assert.match(repeated, /id="catalogEditCancel"[^>]+href="\/catalog"/);
});

test('all editor metadata is escaped rather than inserted into markup or inline scripts', async () => {
  rows.set(42, {
    ...fixture(42),
    title: '"><img src=x onerror="window.editorXSS=1">',
    description: '</textarea><script>window.editorXSS=2</script>',
    author: ['<svg onload="window.editorXSS=3">'],
    license: 'javascript:alert(1)',
  });
  const html = await (await fetch(base + '/catalog/item/42/edit')).text();
  assert.doesNotMatch(html, /<img src=x|<svg onload|<script>window.editorXSS/);
  assert.match(html, /&lt;img/);
  assert.match(html, /&lt;\/textarea&gt;/);
  assert.doesNotMatch(html, /href="javascript:/);
});

test('server-rendered Edit links use the selected numeric ID and validated originating state', async () => {
  const origin = '/catalog?query=Trees&features=Practice&page=3&itemsPerPage=10';
  const html = await (await fetch(base + origin)).text();
  assert.ok(html.includes(`/catalog/item/42/edit?returnTo=${encodeURIComponent(origin)}`));
  assert.match(html, /class="dropdown-item catalog-row-edit"/);
  assert.doesNotMatch(html, /Edit \(not available yet\)/);
  const detailPath = '/catalog/item/42?from=catalog';
  const detail = await (await fetch(base + detailPath)).text();
  assert.match(detail, /catalog-item-edit/);
  assert.ok(detail.includes(`/catalog/item/42/edit?returnTo=${encodeURIComponent(detailPath)}`));
  assert.match(detail, /Traversal exercise 42/);
});

test('all public administrative controls require authentication and an array containing the exact admin role', async () => {
  for (const role of ['anonymous', 'contributor', 'malformed', 'string_admin', 'object', 'stale']) {
    const headers = { 'x-fixture-role': role };
    const catalog = await (await fetch(base + '/catalog', { headers })).text();
    assert.doesNotMatch(catalog, /catalog-row-actions-toggle|catalog-row-edit|catalog-row-delete|catalogDeleteModal/);
    const detail = await (await fetch(base + '/catalog/item/42', { headers })).text();
    assert.doesNotMatch(detail, /catalog-item-edit/);
    assert.equal(
      (await fetch(base + '/catalog/item/42/edit', { headers })).status,
      ['anonymous', 'stale'].includes(role) ? 401 : 403,
    );
  }
});

test('legacy URL rendering allows only HTTP(S) and site-root-relative values', async () => {
  for (const value of [
    null,
    undefined,
    '',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'ftp://fixture.test/file',
    '//attacker.test/x',
    '/\\attacker.test/x',
    'https://user:password@fixture.test',
    'not a URL',
  ]) {
    assert.equal(safeCatalogURL(value), null, String(value));
  }
  for (const value of [
    'https://fixture.test/resource?a=1&b=2',
    'http://fixture.test',
    '/resource',
    '/resource?q=a%20b',
  ]) {
    assert.ok(safeCatalogURL(value), value);
  }
  rows.set(42, {
    ...fixture(42),
    iframe_url: 'javascript:window.catalogXSS=1',
    protocol_url: ['data:text/html,unsafe', '/resource'],
    license: 'javascript:window.catalogXSS=2',
  });
  const detail = await (await fetch(base + '/catalog/item/42')).text();
  assert.doesNotMatch(detail, /(?:href|src)="(?:javascript|data):|<iframe/);
  assert.match(detail, /Preview unavailable/);
  assert.match(detail, /href="\/resource"/);
  assert.match(detail, /javascript:window.catalogXSS=1/);
  assert.equal((await fetch(base + '/catalog/item/999')).status, 404);
  assert.equal((await fetch(base + '/catalog/item/1.5')).status, 400);
});

test('catalog scripts, features, descriptions and filter attributes cannot be broken out of by metadata', async () => {
  const attack = '</script><script>window.catalogXSS=1</script><img src=x onerror=window.catalogXSS=2>';
  rows.set(42, {
    ...fixture(42),
    title: attack,
    description: attack,
    platform_name: attack,
    keywords: [attack],
    features: [attack],
    institution: [attack],
    iframe_url: 'javascript:alert(1)',
  });
  const html = await (await fetch(base + '/catalog')).text();
  assert.doesNotMatch(html, /<script>window.catalogXSS|<img src=x/);
  assert.match(html, /\\u003c\/script>/);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /href="javascript:/);
  const response = await fetch(base + '/catalog/search/export');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /attachment/);
  assert.equal((await response.json()).length, 80);
  assert.deepEqual(attempts, []);
});

test(
  'editor browser interactions, feedback and safe navigation',
  {
    timeout: 120000,
    skip:
      !existsSync(chrome) || !existsSync(bootstrapCache + '/bootstrap.min.css')
        ? 'Requires Chrome and cached Bootstrap assets'
        : false,
  },
  async (t) => {
    const browser = await puppeteer.launch({ executablePath: chrome, headless: true });
    let page;
    const errors = [],
      dialogs = [];
    let acceptDialog = false;
    async function open({ width = 1440, returnTo = '/catalog/item/42' } = {}) {
      if (page) await page.close();
      page = await browser.newPage();
      await page.setViewport({ width, height: 1000 });
      await page.setCacheEnabled(false);
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('dialog', async (dialog) => {
        dialogs.push(dialog.message());
        if (acceptDialog) await dialog.accept();
        else await dialog.dismiss();
      });
      await page.setRequestInterception(true);
      page.on('request', (request) => {
        if (request.url().startsWith(base)) return request.continue();
        const name = request.url().includes('/css/bootstrap.min.css')
          ? 'bootstrap.min.css'
          : request.url().includes('/js/bootstrap.bundle.min.js')
            ? 'bootstrap.bundle.min.js'
            : null;
        return name
          ? request.respond({
              status: 200,
              contentType: name.endsWith('.css') ? 'text/css' : 'application/javascript',
              headers: { 'access-control-allow-origin': '*' },
              body: readFileSync(bootstrapCache + '/' + name),
            })
          : request.abort();
      });
      await page.goto(base + '/catalog/item/42/edit?returnTo=' + encodeURIComponent(returnTo), { waitUntil: 'load' });
      await page.waitForFunction(() => !document.getElementById('catalogEditSave').disabled);
    }
    async function fill(selector, value) {
      await page.$eval(
        selector,
        (input, text) => {
          input.value = text;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        },
        value,
      );
    }
    async function feedback(text) {
      await page.waitForFunction(
        (value) => document.getElementById('catalogEditFeedbackHeading').textContent.includes(value),
        {},
        text,
      );
    }
    try {
      await t.test('desktop and mobile layouts reuse the public shell and prepopulate every field', async () => {
        await open();
        assert.equal(await page.$eval('#edit-title', (input) => input.value), fixture(42).title);
        assert.equal(await page.$$eval('[data-list-field]', (lists) => lists.length), 8);
        assert.equal(await page.$$eval('.site-header', (headers) => headers.length), 1);
        assert.equal(await page.$eval('#edit-description', (input) => input.getAttribute('aria-required')), null);
        assert.equal(await page.$eval('#edit-iframe_url', (input) => input.getAttribute('aria-required')), 'true');
        assert.equal(await page.$('#filterForm, .catalog-edit-sidebar, .search-sidebar-layout'), null);
        assert.doesNotMatch(
          await page.$eval('main', (node) => node.textContent),
          /Filters are available|Browse catalog filters/,
        );
        const desktop = await page.evaluate(() => {
          const main = document.querySelector('main').getBoundingClientRect();
          const url = document.getElementById('edit-iframe_url').getBoundingClientRect();
          const tags = document.querySelector('[data-list-field="protocol_url"]').getBoundingClientRect();
          return { left: main.left, right: innerWidth - main.right, urlWidth: url.width, tagWidth: tags.width };
        });
        assert.ok(Math.abs(desktop.left - desktop.right) < 2, 'the form is centered');
        assert.ok(
          desktop.urlWidth > 400 && desktop.tagWidth > 400,
          'URL and tag inputs use the recovered sidebar space',
        );
        await page.screenshot({ path: '/tmp/splice-phase2-editor-desktop.png', fullPage: true });
        await page.setViewport({ width: 390, height: 844 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({ path: '/tmp/splice-phase2-editor-mobile.png', fullPage: true });
        assert.deepEqual(usage, []);
      });
      await t.test(
        'tags support Enter/add/remove, literal markup and comma rejection without silent splitting',
        async () => {
          await open();
          await page.type('#edit-keywords', '<img src=x onerror=alert(1)>');
          await page.keyboard.press('Enter');
          assert.equal(
            await page.$$eval('[data-list-field="keywords"] [data-value]', (tags) => tags.at(-1).textContent),
            '<img src=x onerror=alert(1)>',
          );
          assert.equal(await page.$('main img'), null);
          await page.type('#edit-protocol', 'LTI');
          await page.click('[data-list-field="protocol"] [data-add-tag]');
          await page.click('[data-list-field="protocol"] [data-value="SPLICE"] button');
          assert.deepEqual(
            await page.$$eval('[data-list-field="protocol"] [data-value]', (tags) =>
              tags.map((tag) => tag.dataset.value),
            ),
            ['LTI'],
          );
          await page.type('#edit-author', 'Surname, Given');
          await page.keyboard.press('Enter');
          assert.match(await page.$eval('#error-author', (node) => node.textContent), /commas/);
          assert.equal(await page.$eval('#edit-author', (input) => input.value), 'Surname, Given');
          assert.equal(attempts.length, 0);
        },
      );
      await t.test(
        'save sends only changed metadata as JSON with CSRF and prevents duplicate submissions',
        async () => {
          await open();
          held = true;
          await fill('#edit-title', 'Changed title');
          const sent = once(server, 'fixture:update');
          await page.click('#catalogEditSave');
          await sent;
          await page.waitForFunction(() => document.getElementById('catalogEditSave').textContent.includes('Saving'));
          await page.evaluate(() => document.getElementById('catalogEditForm').requestSubmit());
          await page.waitForFunction(() => document.getElementById('catalogEditFields').disabled);
          assert.equal(attempts.length, 1);
          assert.deepEqual(attempts[0].payload, { title: 'Changed title' });
          assert.equal(attempts[0].csrf, '1');
          held = false;
          pending();
          await feedback('Changes saved');
          await page.waitForFunction(() => location.pathname === '/catalog/item/42');
        },
      );
      await t.test('validation and transport failures preserve values and show accessible errors', async () => {
        await open();
        mode = 'validation';
        await fill('#edit-title', 'Invalid submitted title');
        await page.click('#catalogEditSave');
        await feedback('Changes were not saved');
        assert.equal(await page.$eval('#edit-title', (input) => input.value), 'Invalid submitted title');
        assert.equal(await page.$eval('#edit-title', (input) => input.getAttribute('aria-invalid')), 'true');
        assert.match(await page.$eval('#error-title', (node) => node.textContent), /usable title/);
        assert.equal(await page.evaluate(() => document.activeElement.id), 'edit-title');
        mode = 'network';
        await page.click('#catalogEditSave');
        await feedback('Update could not be confirmed');
        assert.equal(await page.$eval('#edit-title', (input) => input.value), 'Invalid submitted title');
      });
      await t.test('partial success tracks the saved state and retries with an empty object', async () => {
        await open();
        mode = 'partial';
        await fill('#edit-title', ' Saved title ');
        await page.click('#catalogEditSave');
        await feedback('Saved — search');
        assert.equal(await page.$eval('#edit-title', (input) => input.value), 'Saved title');
        assert.match(await page.$eval('#catalogEditFeedbackMessage', (node) => node.textContent), /saved successfully/);
        mode = 'success';
        await page.click('#catalogEditRetry');
        await feedback('Changes saved');
        assert.deepEqual(attempts.at(-1).payload, {});
        const before = dialogs.length;
        await page.click('#catalogEditCancel');
        await page.waitForFunction(() => location.pathname === '/catalog/item/42');
        assert.equal(dialogs.length, before, 'saved changes must not trigger an unsaved warning');
      });
      await t.test('sync retries do not mark subsequent unsaved edits as saved or navigate away', async () => {
        await open();
        mode = 'partial';
        await fill('#edit-title', 'First save');
        await page.click('#catalogEditSave');
        await feedback('Saved — search');
        await fill('#edit-title', 'Additional unsaved edit');
        mode = 'success';
        await page.click('#catalogEditRetry');
        await feedback('Changes saved');
        assert.deepEqual(attempts.at(-1).payload, {});
        assert.match(
          await page.$eval('#catalogEditFeedbackMessage', (node) => node.textContent),
          /additional edits have not been saved/,
        );
        const before = dialogs.length;
        await page.click('#catalogEditCancel');
        assert.equal(dialogs.length, before + 1);
        assert.match(page.url(), /\/edit\?/);
      });
      await t.test(
        'unchanged incomplete fields are omitted and intentional optional clearing is submitted',
        async () => {
          rows.set(42, { ...fixture(42), title: null, platform_name: '', iframe_url: null });
          await open();
          mode = 'partial';
          await fill('#edit-description', 'A correction');
          await page.click('[data-list-field="programming_language"] [data-value] button');
          await page.click('#catalogEditSave');
          await feedback('Saved — search');
          assert.deepEqual(attempts.at(-1).payload, { description: 'A correction', programming_language: [] });
        },
      );
      await t.test(
        'cancel never writes and unsaved navigation, header search, and browser unload are guarded',
        async () => {
          await open();
          await fill('#edit-description', 'Unsaved correction');
          let count = dialogs.length;
          await page.click('#catalogEditCancel');
          assert.equal(dialogs.length, count + 1);
          assert.match(page.url(), /\/edit\?/);
          await page.type('#searchForm input', 'trees');
          await page.keyboard.press('Enter');
          assert.equal(dialogs.length, count + 2);
          assert.match(page.url(), /\/edit\?/);
          assert.equal(
            await page.evaluate(() => {
              const event = new Event('beforeunload', { cancelable: true });
              window.dispatchEvent(event);
              return event.defaultPrevented;
            }),
            true,
          );
          acceptDialog = true;
          await page.click('#catalogEditCancel');
          await page.waitForFunction(() => location.pathname === '/catalog/item/42');
          acceptDialog = false;
          assert.equal(attempts.length, 0);
        },
      );
      await t.test(
        'return navigation restores query, filters, page and items-per-page using the real catalog',
        async () => {
          await open({ returnTo: '/search?query=trees&features=Practice&page=3&itemsPerPage=10#results' });
          await page.click('#catalogEditCancel');
          await page.waitForFunction(() => document.getElementById('recordCount')?.textContent.includes('21-30'));
          assert.equal(await page.$eval('#itemsPerPage', (input) => input.value), '10');
          assert.equal(await page.$eval('#searchForm input', (input) => input.value), 'trees');
          assert.equal(await page.$eval('[data-filter-option="features"]', (input) => input.checked), true);
          assert.match(page.url(), /page=3/);
          assert.match(page.url(), /itemsPerPage=10/);
          const historyLength = await page.evaluate(() => history.length);
          await page.evaluate(() =>
            [...document.querySelectorAll('.pagination-list a')].find((link) => link.textContent === 'Next >').click(),
          );
          await page.waitForFunction(() => new URL(location.href).searchParams.get('page') === '4');
          assert.equal(
            await page.evaluate(() => history.length),
            historyLength,
            'pagination retains the existing navigation history',
          );
          await page.reload({ waitUntil: 'load' });
          await page.waitForFunction(() => document.getElementById('recordCount')?.textContent.includes('31-40'));
        },
      );
      await t.test(
        'server metadata and response messages remain literal and deleted/mismatched responses are not treated as success',
        async () => {
          rows.set(42, {
            ...fixture(42),
            title: '<img src=x onerror="window.editorXSS=1">',
            description: '</textarea><script>window.editorXSS=2</script>',
          });
          await open();
          assert.equal(await page.evaluate(() => window.editorXSS), undefined);
          assert.equal(await page.$('main img'), null);
          mode = 'mismatch';
          await fill('#edit-title', 'Correction');
          await page.click('#catalogEditSave');
          await feedback('Update could not be confirmed');
          mode = 'deleted';
          await page.click('#catalogEditSave');
          await feedback('This record was deleted');
          assert.equal(await page.$eval('#catalogEditSave', (button) => button.disabled), true);
        },
      );
      await t.test('enabled menu opens the correct editor and Cancel restores the selected catalog state', async () => {
        await open();
        await page.goto(base + '/catalog?query=Trees&features=Practice&page=3&itemsPerPage=10', { waitUntil: 'load' });
        await page.waitForFunction(() => document.getElementById('recordCount')?.textContent.includes('21-30'));
        await page.click('tbody .catalog-row-actions-toggle');
        await page.waitForSelector('tbody .dropdown-menu.show .catalog-row-edit');
        assert.deepEqual(
          await page.$$eval('tbody .dropdown-menu.show .dropdown-item', (links) =>
            links.map((link) => link.textContent.trim()),
          ),
          ['View', 'Edit', 'Delete'],
        );
        const link = await page.$eval('tbody .dropdown-menu.show .catalog-row-edit', (node) => node.href);
        const url = new URL(link);
        assert.equal(url.pathname, '/catalog/item/21/edit');
        assert.equal(url.searchParams.get('returnTo'), '/catalog?query=Trees&features=Practice&page=3&itemsPerPage=10');
        await page.screenshot({ path: '/tmp/splice-phase3-edit-menu.png', fullPage: false });
        await page.click('tbody .dropdown-menu.show .catalog-row-edit');
        await page.waitForSelector('#catalogEditForm');
        assert.equal(await page.$eval('#edit-title', (input) => input.value), fixture(21).title);
        await page.click('#catalogEditCancel');
        await page.waitForFunction(() => document.getElementById('recordCount')?.textContent.includes('21-30'));
        assert.equal(await page.$eval('#itemsPerPage', (input) => input.value), '10');
        assert.equal(attempts.length, 0);
      });
      await t.test('detail Edit uses the same editor and returns to that detail page without writing', async () => {
        rows.set(42, { ...fixture(42), iframe_url: '/resource' });
        await open();
        await page.goto(base + '/catalog/item/42', { waitUntil: 'load' });
        assert.equal(
          await page.$eval('main h1, .catalog-item-container h1', (node) => node.textContent),
          fixture(42).title,
        );
        await page.screenshot({ path: '/tmp/splice-phase3-detail-edit.png', fullPage: false });
        await page.click('.catalog-item-edit');
        await page.waitForSelector('#catalogEditForm');
        assert.equal(await page.$eval('#edit-title', (input) => input.value), fixture(42).title);
        assert.equal(await page.$eval('#catalogEditCancel', (link) => new URL(link.href).pathname), '/catalog/item/42');
        await page.click('#catalogEditCancel');
        await page.waitForSelector('.catalog-item-edit');
        assert.equal(attempts.length, 0);
      });
      await t.test('Edit links remain correct after dynamic filtering, page and page-size changes', async () => {
        await open();
        await page.goto(base + '/catalog', { waitUntil: 'load' });
        await page.waitForFunction(() => document.getElementById('recordCount')?.textContent.includes('of 80'));
        await page.type('#query', 'Trees');
        await page.waitForResponse((response) => response.url().includes('/search/results?terms=Trees'));
        await page.click('#catalogFiltersToggle');
        await page.waitForSelector('#catalogFilterDrawer.show');
        await page.waitForFunction(() => document.activeElement.id === 'catalogFilterDrawer');
        await page.$eval('[data-filter-option="features"][value="Practice"]', (node) => node.closest('label').click());
        await page.click('#catalogFilterDrawer .btn-close');
        await page.waitForSelector('.offcanvas-backdrop', { hidden: true });
        await page.waitForFunction(
          () => getComputedStyle(document.getElementById('catalogFilterDrawer')).visibility === 'hidden',
        );
        await page.select('#itemsPerPage', '10');
        await page.evaluate(() =>
          [...document.querySelectorAll('.pagination-list a')].find((link) => link.textContent === '2').click(),
        );
        await page.waitForFunction(() => new URL(location.href).searchParams.get('page') === '2');
        const state = await page.evaluate(() => location.pathname + location.search);
        const link = new URL(await page.$eval('tbody .catalog-row-edit', (node) => node.href));
        assert.equal(link.pathname, '/catalog/item/11/edit');
        assert.equal(link.searchParams.get('returnTo'), state);
        await page.setExtraHTTPHeaders({ 'x-fixture-role': 'string_admin' });
        await page.goto(base + '/catalog', { waitUntil: 'load' });
        assert.equal(await page.$('.catalog-row-edit'), null);
        assert.equal(await page.$('.catalog-row-delete'), null);
        await page.goto(base + '/catalog/item/42', { waitUntil: 'load' });
        assert.equal(await page.$('.catalog-item-edit'), null);
      });
      await t.test(
        'an edited fixture that no longer matches the originating filter disappears naturally after Save',
        async () => {
          await open();
          mode = 'persist';
          await page.goto(base + '/catalog?features=Practice&page=3&itemsPerPage=10', { waitUntil: 'load' });
          await page.waitForFunction(() => document.getElementById('recordCount')?.textContent.includes('21-30'));
          await page.click('tbody .catalog-row-actions-toggle');
          await page.click('tbody .dropdown-menu.show .catalog-row-edit');
          await page.waitForSelector('#catalogEditForm');
          await page.click('[data-list-field="features"] [data-value] button');
          await page.type('#edit-features', 'Other feature');
          await page.keyboard.press('Enter');
          await page.click('#catalogEditSave');
          await feedback('Changes saved');
          await page.waitForFunction(() => document.getElementById('recordCount')?.textContent.includes('of 79'));
          assert.equal(
            await page.$eval('[data-filter-option="features"][value="Practice"]', (input) => input.checked),
            true,
          );
          assert.equal(new URL(page.url()).searchParams.get('page'), '3');
          assert.equal(await page.$('tbody .catalog-row-delete[data-item-id="21"]'), null);
          assert.deepEqual(rows.get(21).features, ['Other feature']);
        },
      );
      await t.test(
        'malicious metadata stays literal in static/dynamic rows, filters, descriptions and detail fields',
        async () => {
          const text = '"><img src=x onerror=window.catalogXSS=1>';
          rows = new Map([
            [
              42,
              {
                ...fixture(42),
                title: text,
                description: '</script><script>window.catalogXSS=2</script>',
                features: [text],
                keywords: [text],
                author: [text],
                institution: [text],
                natural_language: [text],
                programming_language: [text],
                protocol: [text],
                protocol_url: ['javascript:window.catalogXSS=3'],
                platform_name: text,
                license: 'data:text/html,unsafe',
                iframe_url: 'javascript:window.catalogXSS=4',
              },
            ],
          ]);
          await open();
          await page.goto(base + '/catalog', { waitUntil: 'load' });
          await page.waitForFunction(() => document.getElementById('recordCount')?.textContent.includes('of 1'));
          assert.equal(await page.evaluate(() => window.catalogXSS), undefined);
          assert.equal(await page.$('main img'), null);
          assert.equal(await page.$eval('tbody td:nth-child(3) a', (link) => link.textContent), text);
          assert.equal(await page.$('tbody td:nth-child(6) a'), null);
          await page.click('tbody .feature-link');
          assert.equal(
            await page.$$eval(
              '[data-filter-option="features"]',
              (inputs) => inputs.find((input) => input.checked)?.value,
            ),
            text,
          );
          await page.goto(base + '/catalog/item/42', { waitUntil: 'load' });
          assert.equal(await page.evaluate(() => window.catalogXSS), undefined);
          assert.equal(await page.$('.catalog-item-container img'), null);
          assert.equal(await page.$('#previewIframe'), null);
          assert.equal(
            await page.$$eval('.catalog-item-container [href]', (links) =>
              links.some((link) => /^(?:javascript|data):/i.test(link.getAttribute('href'))),
            ),
            false,
          );
          assert.match(
            await page.$eval('.catalog-item-container', (node) => node.textContent),
            /javascript:window.catalogXSS=4/,
          );
        },
      );
      assert.deepEqual(errors, []);
    } finally {
      if (page) await page.close();
      await browser.close();
    }
  },
);
