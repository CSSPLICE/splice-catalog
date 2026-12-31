import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import puppeteer from 'puppeteer';
import { bundlesCatalogEnabled, bundlesPrototypeEnabled, createBundleCatalogRouter } from '../src/routes/bundleCatalog.ts';
import viewRoutes from '../src/routes/view.ts';
import { AppDataSource } from '../src/db/data-source.ts';
import { CatalogController } from '../src/controllers/CatalogController.ts';
import { ReviewController, reviewController } from '../src/controllers/ReviewController.ts';
import { ValidationJob } from '../src/db/entities/ValidationJob.ts';
import { slc_tools_catalog } from '../src/db/entities/SLCToolsCatalog.ts';
import { BundleService } from '../src/services/BundleService.ts';
import { BundleSearch } from '../src/services/BundleSearch.ts';
import { bundleItemPath, contentBundleNavigation } from '../src/services/bundleNavigation.ts';
import { slc_bundle_catalog } from '../src/db/entities/SLCBundleCatalog.ts';
import { bundlesMysql, bundlesMysqlEnabled, seedBundleTestContent } from './helpers/bundles-mysql.mjs';
import { bundlesMeili, bundlesMeiliEnabled } from './helpers/bundles-meili.mjs';
import { contentMetadata } from './fixtures/bundles-catalog.mjs';

const catalog = '/bundlecatalog/';
const demo = `${catalog}demo/data-structures-in-practice`;
const chrome = process.env.CHROME_BIN;
const chromeWS = process.env.PUBLIC_BUNDLES_BROWSER_WS;
const bootstrap = resolve('node_modules/.cache/usage-dashboard');
const dockerOrigin = process.env.PUBLIC_BUNDLES_DOCKER_ORIGIN;
const browserOrigin = process.env.PUBLIC_BUNDLES_BROWSER_ORIGIN || dockerOrigin;
const artifacts = process.env.PUBLIC_BUNDLES_SCREENSHOTS;
const browserAvailable = !!(chromeWS || (chrome && existsSync(chrome)));
const fixtureActor = { subject: 'prototype-fixture', roles: ['admin'] };

test('public Bundles can run independently of the development-only demonstration', () => {
  assert.equal(bundlesPrototypeEnabled({ NODE_ENV: 'production', PUBLIC_BUNDLES_PROTOTYPE: 'true' }), false);
  assert.equal(bundlesPrototypeEnabled({ NODE_ENV: 'development' }), false);
  assert.equal(bundlesPrototypeEnabled({ NODE_ENV: 'development', PUBLIC_BUNDLES_PROTOTYPE: 'true' }), true);
  const publicOnly = { NODE_ENV: 'production', PUBLIC_BUNDLES_CATALOG: 'true', PUBLIC_BUNDLES_PROTOTYPE: 'true' };
  assert.equal(bundlesCatalogEnabled(publicOnly), true);
  assert.equal(bundlesPrototypeEnabled(publicOnly), false);
  assert.equal(bundlesCatalogEnabled({ NODE_ENV: 'production', PUBLIC_BUNDLES_PROTOTYPE: 'true' }), false);
});

async function withBrowser(origin, run, { role } = {}) {
  const browser = chromeWS
    ? await puppeteer.connect({ browserWSEndpoint: chromeWS })
    : await puppeteer.launch({ executablePath: chrome, headless: true });
  try {
    const errors = [];
    async function newPage() {
      const page = await browser.newPage();
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setViewport({ width: 1440, height: 1050 });
      await page.setRequestInterception(true);
      page.on('request', async (request) => {
      if (new URL(request.url()).origin === origin) {
        const requestHeaders = request.headers();
        if (role) requestHeaders['x-prototype-fixture-role'] = role;
        if (!chromeWS || origin === browserOrigin) return request.continue({ headers: requestHeaders });
        const response = await fetch(request.url(), {
          headers: requestHeaders, method: request.method(), body: request.postData(), redirect: 'manual',
        });
        const headers = Object.fromEntries(response.headers);
        delete headers['content-encoding'];
        delete headers['content-length'];
        return request.respond({ status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) });
      }
      const assets = {
        'https://cdn.jsdelivr.net/npm/bootstrap@5.1.3/dist/css/bootstrap.min.css': ['bootstrap.min.css', 'text/css'],
        'https://cdn.jsdelivr.net/npm/bootstrap@5.1.3/dist/js/bootstrap.bundle.min.js': [
          'bootstrap.bundle.min.js',
          'application/javascript',
        ],
      };
      const asset = assets[request.url()];
      if (!asset) return request.abort();
      const [name, contentType] = asset;
      const file = join(bootstrap, name);
      if (!existsSync(file)) return request.continue();
      return request.respond({
        status: 200,
        contentType,
        headers: { 'access-control-allow-origin': '*' },
        body: await readFile(file),
      });
      });
      return page;
    }
    const page = await newPage();
    if (artifacts) await mkdir(artifacts, { recursive: true });
    const open = async (path) => {
      const response = await page.goto(origin + path, { waitUntil: 'networkidle0' });
      assert.equal(response.status(), 200);
    };
    const text = (selector, value) =>
      page.waitForFunction(
        (selector, value) => document.querySelector(selector)?.textContent.includes(value),
        {},
        selector,
        value,
      );
    const shot = async (name, fullPage = true) => {
      if (artifacts) await page.screenshot({ path: join(artifacts, name + '.png'), fullPage });
    };
    await run({ page, open, text, shot, newPage });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

test('Public Bundle prototype with disposable MySQL and Meilisearch', { skip: !bundlesMysqlEnabled || !bundlesMeiliEnabled, timeout: 120_000 }, async (t) => {
  const { openSchema } = await bundlesMysql(t);
  const db = await openSchema(t);
  await db.runMigrations();
  const { service, uid } = await bundlesMeili(t);
  const search = new BundleSearch(db, uid, service);
  await search.rebuild();
  const bundles = new BundleService(db, undefined, search);
  const app = express();
  app.set('views', resolve('src/views'));
  app.set('view engine', 'ejs');
  app.use(express.json());
  app.locals.bundlesPrototypeEnabled = true;
  app.locals.bundlesCatalogEnabled = true;
  app.use(express.static(resolve('src/public')));
  app.use((req, res, next) => {
    const admin = req.get('x-prototype-fixture-role') === 'admin';
    req.oidc = { isAuthenticated: () => admin, user: admin ? { sub: fixtureActor.subject, 'https://roles': fixtureActor.roles } : null };
    res.locals.isAdmin = admin;
    res.locals.user = admin ? { nickname: 'Fixture administrator' } : null;
    next();
  });
  app.use('/bundlecatalog', createBundleCatalogRouter(db, search, true));
  app.use('/without-demo', createBundleCatalogRouter(db, search, false));
  const catalogController = new CatalogController();
  t.mock.method(AppDataSource, 'getRepository', db.getRepository.bind(db));
  t.mock.method(AppDataSource, 'transaction', db.transaction.bind(db));
  t.mock.method(reviewController, 'startJob', new ReviewController(db, true).startJob);
  app.get('/catalog/item/:id', (req, res) => catalogController.getCatalogItemByID(req, res));
  app.use(viewRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => server.close(done)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (path = catalog, options) => fetch(origin + path, options);

  await t.test('a public catalog with the demo disabled serves neither demo pages nor demo filter choices', async () => {
    const html = await (await request('/without-demo/')).text();
    assert.doesNotMatch(html, /data-catalog-demonstration|Data Structures in Practice|Prototype/);
    assert.equal((await request('/without-demo/demo')).status, 404);
    assert.equal((await request('/without-demo/demo/data-structures-in-practice/contents')).status, 404);
  });

  await t.test('zero records render a public empty state and an empty export', async () => {
    const html = await (await request()).text();
    assert.match(html, /No Bundles have been added/);
    assert.match(html, /0 catalog records · 1 demonstration/);
    assert.match(html, /Showing 1–1 of 1 results/);
    assert.doesNotMatch(html, /id="catalogBulkDelete"/);
    assert.deepEqual(await (await request(catalog + 'download')).json(), []);
  });

  const content = await seedBundleTestContent(db, contentMetadata);
  async function seed(id, title, type, contains) {
    const result = await bundles.upsert(
      fixtureActor,
      id,
      {
        title,
        type,
        contains,
        description: `${title} description`,
        platform_name: 'Fixture',
        url: 'https://example.invalid/resource',
        keywords: ['Data Structures'],
        natural_language: ['en'],
      },
      null,
    );
    return result.bundle.id;
  }
  const section = await seed('section', 'Fixture Section', 'section', [content.persistentID, 'unresolved-pid']);
  const first = await seed('chapter-first', 'First Chapter', 'chapter', ['section']);
  const second = await seed('chapter-second', 'Second Chapter', 'chapter', ['section']);
  const book = await seed('book', 'Fixture Book', 'book', ['chapter-second', 'section', 'missing', 'chapter-first']);
  const untyped = await seed('untyped', 'Untyped <b> title', null, []);

  await t.test('catalog filters and download agree and preserve escaped public metadata', async () => {
    const html = await (await request(`${catalog}?type=unset&platform=Fixture&keyword=Data%20Structures`)).text();
    assert.match(html, /Untyped &lt;b&gt; title/);
    assert.match(html, /Download results \(1\)/);
    assert.doesNotMatch(html, /data-catalog-record-id="[^"]*"[^]*Fixture Book/);
    const exported = await request(`${catalog}download?type=unset&platform=Fixture&keyword=Data%20Structures`);
    assert.match(exported.headers.get('content-disposition'), /attachment.*bundles-catalog\.json/);
    const [record, ...others] = await exported.json();
    assert.deepEqual(others, []);
    assert.equal(record.title, 'Untyped <b> title');
    assert.equal(record.persistentID, 'untyped');
    assert.equal(record.id, undefined);
    assert.match(await (await request(`${catalog}?query=nonexistent`)).text(), /No Bundles match the current filters/);
  });

  await t.test('real membership reads preserve order, filter invalid targets and link multiple parents', async () => {
    const html = await (await request(`${catalog}item/${book}`)).text();
    assert.ok(html.indexOf('Second Chapter</a>') < html.indexOf('First Chapter</a>'));
    assert.doesNotMatch(html, /Fixture Section|unresolved-pid|View validation findings|membershipRevision/);
    const fragment = await (await request(`${catalog}item/${section}/contents`)).text();
    assert.match(fragment, new RegExp(`/catalog/item/${content.id}`));
    assert.doesNotMatch(fragment, /unresolved-pid/);
    const child = await (await request(`${catalog}item/${section}?returnTo=https://example.invalid`)).text();
    assert.match(child, new RegExp(`/bundlecatalog/item/${first}">First Chapter`));
    assert.match(child, new RegExp(`/bundlecatalog/item/${second}">Second Chapter`));
    assert.doesNotMatch(child, /href="https:\/\/example.invalid">Bundles Catalog/);
    assert.equal((await request(`${catalog}item/not-a-number`)).status, 404);
    assert.equal((await request(`${catalog}demo/toString`)).status, 404);
    const trail = [book, first, section].map(bundleItemPath);
    const contextual = await contentBundleNavigation(
      content.persistentID,
      {
        bundleTrail: trail,
        bundleOrigin: trail[1],
      },
      db,
    );
    assert.equal(contextual.context.title, 'First Chapter');
    assert.deepEqual(
      contextual.context.trail.map(({ href }) => href),
      trail,
    );
    assert.equal(contextual.parents[0].synthetic, false);
    const invalid = await contentBundleNavigation(
      content.persistentID,
      {
        bundleTrail: [trail[0], trail[2]],
        bundleOrigin: trail[0],
      },
      db,
    );
    assert.equal(invalid.context, null);
  });

  await t.test('admin preview is role-gated and mutation HTTP routes are absent', async () => {
    const admin = await (await request(catalog, { headers: { 'x-prototype-fixture-role': 'admin' } })).text();
    assert.match(admin, /id="catalogBulkDelete"/);
    assert.match(admin, /Delet\w+ is disabled/);
    assert.doesNotMatch(
      await (await request()).text(),
      /id="bundleDeletePreview"|class="form-check-input catalog-select-record"/,
    );
    for (const [method, path] of [
      ['POST', 'bulk-delete/execute'],
      ['POST', `item/${untyped}`],
      ['DELETE', `item/${untyped}`],
    ]) {
      assert.equal(
        (await request(catalog + path, { method, headers: { 'x-prototype-fixture-role': 'admin' } })).status,
        404,
      );
    }
    assert.equal(await db.getRepository(slc_bundle_catalog).count(), 5);
  });

  await t.test(
    'admin browser selects, previews and closes without a write request',
    { skip: !browserAvailable },
    async () => {
      for (let index = 1; index <= 7; index++) {
        await seed(`selection-${index}`, `Selection fixture ${index}`, null, []);
      }
      await withBrowser(origin, async ({ page, open, text, shot }) => {
        const nonReads = [];
        page.on('request', (request) => {
          if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method())) nonReads.push(request.method());
        });
        await open(`${catalog}?itemsPerPage=10`);
        await page.waitForSelector('#catalogSelectionBar:not([hidden])');
        assert.ok(await page.$eval('.table-striped', (table) => getComputedStyle(table).getPropertyValue('--bs-table-striped-bg')));
        assert.ok(await page.$eval('#catalogSelectionBar', (bar) => bar.getBoundingClientRect().height < 48));
        await shot('bundles-admin-desktop');
        const selections = await page.$$('.catalog-select-record');
        await selections[0].click();
        await selections[1].click();
        await text('#catalogBulkDeleteLabel', '(2)');
        await page.click('#catalogBulkDelete');
        await page.waitForSelector('#bundleDeletePreview[open]');
        await text('#bundleDeleteCount', '2 selected Bundles');
        assert.equal(await page.$$eval('#bundleDeleteRecords li', (items) => items.length), 2);
        await shot('08-admin-preview-fixture');
        await page.click('#bundleDeletePreview button');
        await page.click('#catalogSelectPage');
        await text('#catalogSelectionSummary', '10 selected');
        await Promise.all([page.waitForNavigation(), page.click('[data-page-action="next"]')]);
        assert.equal(await page.$eval('#catalogSelectPage', (checkbox) => checkbox.checked), false);
        assert.equal(await page.$('[data-catalog-demonstration] .catalog-select-record'), null);
        await page.click('#catalogSelectMatching');
        await text('#catalogSelectionSummary', '12 selected');
        await page.click('#catalogBulkDelete');
        await text('#bundleDeleteCount', '12 selected Bundles');
        assert.doesNotMatch(await page.$eval('#bundleDeleteRecords', (records) => records.textContent), /Prototype/);
        await page.click('#bundleDeletePreview button');
        await Promise.all([page.waitForNavigation(), page.click('[data-page-action="previous"]')]);
        assert.equal(await page.$eval('#catalogSelectPage', (checkbox) => checkbox.checked), true);
        await page.click('#catalogClearSelection');
        assert.equal(await page.$eval('#catalogBulkDelete', (button) => button.disabled), true);
        assert.deepEqual(nonReads, []);

        const first = await page.$eval('tr[data-catalog-record-id]', (row) => Number(row.dataset.catalogRecordId));
        await page.click('.catalog-select-record');
        await Promise.all([page.waitForNavigation(), page.click('[data-page-action="next"]')]);
        const last = await page.$eval('tr[data-catalog-record-id]', (row) => Number(row.dataset.catalogRecordId));
        await page.click('.catalog-select-record');
        await text('#downloadResultsBtn', 'Download selected (2)');
        await page.evaluate(() => {
          const createObjectURL = URL.createObjectURL;
          URL.createObjectURL = (blob) => {
            window.testBundleDownload = blob.text();
            return createObjectURL(blob);
          };
        });
        const response = page.waitForResponse((response) => response.request().method() === 'POST' &&
          new URL(response.url()).pathname === '/bundlecatalog/download');
        await page.focus('#downloadResultsBtn');
        await page.keyboard.press('Enter');
        const exported = await response;
        assert.equal(exported.status(), 200);
        assert.deepEqual(JSON.parse(exported.request().postData()).ids, [first, last]);
        await page.waitForFunction(() => window.testBundleDownload !== undefined);
        const records = JSON.parse(await page.evaluate(() => window.testBundleDownload));
        assert.deepEqual(records.map(({ title }) => title), ['Fixture Section', 'Selection fixture 6']);
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await open(`${catalog}?itemsPerPage=10`);
        await text('#catalogSelectionSummary', '2 selected');
        await shot('bundles-admin-mobile');
      }, { role: 'admin' });
    },
  );

  await t.test('authorized provider JSON populates the real public hierarchy and reverse links', async (sub) => {
    await db.getRepository(slc_tools_catalog).insert({ catalog_type: 'SLCToolsCatalog', platform_name: 'Workshop',
      url: 'https://example.invalid/workshop' });
    const resource = await seedBundleTestContent(db, { ...contentMetadata, id: 2,
      persistentID: 'urn:phase7:exercise', title: 'Workshop tree exercise' });
    const persistentID = (name) => `urn:phase7:${name}`;
    const entry = (name, title, type, contains) => ({
      catalog_type: 'SLCBundle', persistentID: persistentID(name), title, type, contains,
      platform_name: 'Workshop', url: `https://example.invalid/workshop/${name}`,
      description: 'A workshop learning resource with examples and exercises. '.repeat(8),
      natural_language: ['en'],
    });
    const records = [
      entry('book', 'Workshop algorithms handbook with a long unbroken reference IdentifierWithNoWordBreaksForMobileLayout',
        'book', ['z-chapter', 'missing', 'a-chapter', 'empty-chapter', 'shared-section'].map(persistentID)),
      entry('a-chapter', 'Alpha chapter', 'chapter', [persistentID('shared-section')]),
      entry('z-chapter', 'Zeta chapter', 'chapter', ['second-section', 'shared-section'].map(persistentID)),
      entry('shared-section', 'Shared traversal section', 'section', [resource.persistentID, persistentID('missing')]),
      entry('second-section', 'Second traversal section', 'section', [resource.persistentID]),
      entry('empty-chapter', 'Standalone chapter', 'chapter', [persistentID('missing')]),
    ];
    const previousOrigin = process.env.baseURL;
    process.env.baseURL = origin;
    sub.after(() => {
      if (previousOrigin === undefined) delete process.env.baseURL;
      else process.env.baseURL = previousOrigin;
    });
    async function upload(batch) {
      const data = new FormData();
      data.append('file', new Blob([JSON.stringify(batch)], { type: 'application/json' }), 'workshop.json');
      const result = await request('/upload', { method: 'POST', body: data, redirect: 'manual',
        headers: { origin, 'x-prototype-fixture-role': 'admin' } });
      assert.equal(result.status, 303);
      const id = result.headers.get('location').split('/').at(-1);
      for (let attempt = 0; attempt < 100; attempt++) {
        const job = await db.getRepository(ValidationJob).findOneBy({ id });
        if (job && job.status !== 'processing') {
          assert.equal(job.status, 'complete');
          assert.equal(job.rejected, 0);
          return job;
        }
        await delay(50);
      }
      assert.fail('Provider upload did not finish');
    }
    assert.equal((await upload(records)).saved, records.length);
    const pathFor = async (name) => bundleItemPath((await bundles.getBundle(persistentID(name))).bundle.id);
    const root = await pathFor('book');
    const zeta = await pathFor('z-chapter');
    const alpha = await pathFor('a-chapter');
    const shared = await pathFor('shared-section');
    const empty = await pathFor('empty-chapter');
    const exercise = `/catalog/item/${resource.id}`;
    const body = async (path) => (await request(path)).text();
    const rootHTML = await body(root);
    assert.ok(rootHTML.indexOf('Zeta chapter') < rootHTML.indexOf('Alpha chapter'));
    assert.doesNotMatch(rootHTML, /urn:phase7:missing|Shared traversal section/);
    assert.doesNotMatch(rootHTML, new RegExp(`data-bundle-contents="${empty}/contents"`));
    assert.doesNotMatch(await body(empty), /id="bundleContentsHeading"/);
    const sharedHTML = await body(shared);
    assert.match(sharedHTML, /Zeta chapter/);
    assert.match(sharedHTML, /Alpha chapter/);

    const direct = await body(exercise);
    assert.match(direct, /Shared traversal section[\s\S]*Second traversal section/);
    assert.match(direct, /← Content Catalog/);
    assert.doesNotMatch(direct, /data-back-to-bundle|\(Prototype\)/);
    const forged = new URLSearchParams({ bundleOrigin: 'https://example.invalid', bundleTrail: shared });
    assert.doesNotMatch(await body(`${exercise}?${forged}`), /data-back-to-bundle/);
    const wrongTrail = new URLSearchParams([['bundleTrail', root], ['bundleTrail', shared], ['bundleOrigin', root]]);
    assert.doesNotMatch(await body(`${shared}?${wrongTrail}`), /data-back-to-bundle/);

    if (browserAvailable) {
      await withBrowser(origin, async ({ page, open, text, shot, newPage }) => {
        await page.setViewport({ width: 1440, height: 720 });
        await open(root);
        const zetaToggle = `[data-bundle-contents="${zeta}/contents"]`;
        await page.focus(zetaToggle);
        await page.keyboard.press('Enter');
        await text('.bundle-contents-children', 'Second traversal section');
        assert.ok(await page.$eval(zetaToggle, (toggle) => Boolean(document.getElementById(toggle.getAttribute('aria-controls')))));
        await page.click('#bundleExpandAll');
        await text('#bundleTreeStatus', 'Finished expanding contents.');
        assert.equal(await page.$$eval('a.bundle-contents-title[href^="/catalog/item/"]', (links) => links.length), 3);
        await shot('phase7-database-hierarchy');
        const scroll = await page.$eval('.bundle-contents-list', async (tree) => {
          window.scrollTo({ top: tree.getBoundingClientRect().top + window.scrollY - 100, behavior: 'instant' });
          await new Promise((resolve) => requestAnimationFrame(resolve));
          return window.scrollY;
        });
        assert.ok(scroll > 0);
        await page.waitForFunction((expected) => {
          const stored = JSON.parse(localStorage.getItem('splice:bundle-view:' + history.state?.bundleView));
          return stored?.expanded.length === 5 && Math.abs(stored.scrollY - expected) < 6;
        }, {}, scroll);
        const restore = (tab, expectedScroll = scroll) => tab.waitForFunction((expected) =>
          document.querySelectorAll('[data-bundle-contents][aria-expanded="true"]').length === 5 &&
          Math.abs(window.scrollY - expected) < 6, {}, expectedScroll);
        const exerciseLink = `a.bundle-contents-title[href^="${exercise}?"]`;
        const popupLink = await page.$eval(`a[data-bundle-new-tab][href^="${exercise}?"]`, (link) => {
          if (link.target !== '_blank') throw new Error('Expected a new-tab link');
          return link.href;
        });
        const popup = await newPage();
        try {
          await popup.setViewport(page.viewport());
          await popup.goto(popupLink, { waitUntil: 'networkidle0' });
          await popup.waitForSelector('[data-back-to-bundle]');
          await Promise.all([popup.waitForNavigation(), popup.click('[data-back-to-bundle]')]);
          await restore(popup);
        } finally {
          await popup.close();
        }
        await Promise.all([page.waitForNavigation(), page.click(exerciseLink)]);
        await text('[aria-labelledby="contentBundleParentsHeading"]', 'Shared traversal section');
        await shot('phase7-reverse-slc');
        await page.goBack({ waitUntil: 'domcontentloaded' });
        await restore(page);
        await page.goForward({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-back-to-bundle]');
        await Promise.all([page.waitForNavigation(), page.click('[data-back-to-bundle]')]);
        await restore(page);
        const alphaLink = `a.bundle-contents-title[href^="${alpha}?"]`;
        const alphaScroll = await page.$eval(alphaLink, async (link) => {
          link.scrollIntoView({ block: 'center', behavior: 'instant' });
          await new Promise((resolve) => requestAnimationFrame(resolve));
          return window.scrollY;
        });
        await Promise.all([page.waitForNavigation(), page.click(alphaLink)]);
        await text('h1', 'Alpha chapter');
        await Promise.all([page.waitForNavigation(), page.click('[data-back-to-bundle]')]);
        await restore(page, alphaScroll);
        await page.click('#bundleCollapseAll');
        assert.equal(await page.$$('[data-bundle-contents][aria-expanded="true"]').then((nodes) => nodes.length), 0);

        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await open(root);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await shot('phase7-hierarchy-mobile');
        await bundles.deleteBundle(fixtureActor, persistentID('z-chapter'));
        await page.click(zetaToggle);
        await text('#bundleTreeStatus', 'Contents could not load');
      });
    } else {
      await bundles.deleteBundle(fixtureActor, persistentID('z-chapter'));
    }
    assert.equal((await request(zeta)).status, 404);
    assert.doesNotMatch(await body(root), /Zeta chapter/);
    assert.doesNotMatch(await body(shared), /Zeta chapter/);
    const section = records.find(({ persistentID: id }) => id === persistentID('shared-section'));
    assert.equal((await upload([{ ...section, contains: [] }])).updated, 1);
    assert.doesNotMatch(await body(shared), /id="bundleContentsHeading"/);
    assert.doesNotMatch(await body(exercise), /Shared traversal section/);
    assert.match(await body(exercise), /Second traversal section/);
  });

  await t.test('search outages preserve detail navigation and reject matching exports', async () => {
    await service.deleteIndex(uid, true);
    assert.equal((await request(catalog + '?query=fixture')).status, 503);
    assert.equal((await request(catalog + 'download?query=fixture')).status, 503);
    assert.equal((await request(catalog + 'item/' + book)).status, 200);
  });
});

test(
  'Public Bundles in regular Docker Chrome with imported OpenDSA data',
  { skip: !dockerOrigin || !browserAvailable, timeout: 120_000 },
  async (t) => {
    const provider = JSON.parse(await readFile('data/OpenDSABooks.json', 'utf8'));
    const exportFromDocker = (url) => {
      const { pathname, search } = new URL(url);
      return fetch(dockerOrigin + pathname + search);
    };
    await withBrowser(browserOrigin, async ({ page, open, text, shot }) => {
      const titleLink = '.bundle-title-link';
      await t.test(
        'homepage and visitor list distinguish 11 catalog records from the discoverable demonstration',
        async () => {
          await open('/');
          await text('.home-stat-card[href="/bundlecatalog/"]', String(provider.length));
          assert.deepEqual(
            await page.$$eval('#catalogDropdown + ul a', (links) => links.map((link) => link.textContent)),
            ['Content Catalog', 'Tools Catalog', 'Dataset Catalog', 'Bundles Catalog', 'Search Explanation'],
          );
          await shot('01-homepage');
          await Promise.all([page.waitForNavigation(), page.click('.home-stat-card[href="/bundlecatalog/"]')]);
          await text('#recordCount', `Showing 1–12 of ${provider.length + 1} results`);
          await text('#bundleResultBreakdown', '11 catalog records · 1 demonstration');
          assert.equal(await page.$eval('#bundleResultBreakdown', (el) => Boolean(el.closest('.catalog-results-settings'))), true);
          const controlRows = await page.$$eval('#bundleSort, #itemsPerPage', (controls) =>
            controls.map((el) => el.getBoundingClientRect().top));
          assert.ok(Math.abs(controlRows[0] - controlRows[1]) < 1);
          assert.deepEqual(await page.$$eval(titleLink, (links) => links.map((link) => link.textContent)), [
            ...provider.map(({ title }) => title),
            'Data Structures in Practice (Prototype)',
          ]);
          assert.equal(
            await page.$eval('[data-catalog-demonstration] .catalog-row-view', (link) => new URL(link.href).pathname),
            demo,
          );
          const download = await page.$eval('#downloadResultsBtn', (link) => link.href);
          assert.equal((await (await exportFromDocker(download)).json()).length, provider.length);
          assert.equal(await page.$('#catalogBulkDelete'), null);
          assert.equal(await page.$('.catalog-select-record'), null);
          await shot('02-bundles-catalog-visitor');
          const firstToggle = 'tr[data-catalog-record-id] .catalog-row-actions-toggle';
          await page.focus(firstToggle);
          await page.keyboard.press('Enter');
          const actions = await page.$$eval('.dropdown-menu.show a', (links) => links.map((link) => link.textContent));
          assert.deepEqual(actions, ['View', 'Download Bundle']);
          await page.keyboard.press('Escape');
          assert.equal(await page.$eval(firstToggle, (button) => button.getAttribute('aria-expanded')), 'false');
        },
      );

      await t.test('filters, downloads, the shared page size and page navigation operate on Docker data', async () => {
        await Promise.all([page.waitForNavigation(), page.select('#itemsPerPage', '10')]);
        await text('#recordCount', 'Showing 1–10 of 12 results');
        await text('#bundleResultBreakdown', '11 catalog records · 1 demonstration');
        await Promise.all([page.waitForNavigation(), page.click('[data-page-action="next"]')]);
        await text('#recordCount', 'Showing 11–12 of 12 results');
        assert.equal(await page.$$eval(titleLink, (links) => links.length), 2);
        await page.click('[data-catalog-demonstration] .catalog-row-actions-toggle');
        await Promise.all([page.waitForNavigation(), page.click('[data-catalog-demonstration] .catalog-row-view')]);
        await text('h1', 'Data Structures in Practice');
        await page.goBack({ waitUntil: 'networkidle0' });
        await text('#recordCount', 'Showing 11–12 of 12 results');
        await page.click('#catalogFiltersToggle');
        await page.waitForSelector('#catalogFilterDrawer.show #bundleQuery', { visible: true });
        await page.type('#bundleQuery', 'CS3');
        await page.select('#bundlePlatform', 'OpenDSA');
        await shot('04-bundle-search-filters');
        await Promise.all([page.waitForNavigation(), page.locator('button[form="bundleFilters"]').click()]);
        await text('#recordCount', 'of 3 results');
        const exportURL = await page.$eval('#downloadResultsBtn', (link) => link.href);
        const exported = await (await exportFromDocker(exportURL)).json();
        assert.equal(exported.length, 3);
        assert.ok(exported.every(({ platform_name }) => platform_name === 'OpenDSA'));
        await shot('04-bundle-search-results');
        await open(`${catalog}?query=nomatchingrecords`);
        await text('tbody', 'No Bundles match the current filters.');
        assert.equal(await page.$eval('#downloadResultsBtn', (button) => button.disabled), true);
        await open(`${catalog}?query=Data+Structures+in+Practice`);
        await text('#bundleResultBreakdown', '0 catalog records · 1 demonstration');
        assert.equal(await page.$('[data-catalog-record-id]'), null);
      });

      await t.test('provider details come from MySQL and leave the empty relationships explicit', async () => {
        await open(catalog);
        await Promise.all([page.waitForNavigation(), page.click('tbody tr:nth-child(2) .bundle-title-link')]);
        await text('h1', provider[1].title);
          assert.equal(await page.$('#bundleContentsHeading'), null);
          assert.equal(await page.$('#bundleParentsHeading'), null);
        assert.equal(await page.$eval('.bundle-detail-heading a', (link) => link.href), provider[1].url);
        assert.doesNotMatch(
          await page.$eval('main', (main) => main.textContent),
          /Validation findings|Synthetic demonstration/,
        );
        await shot('03-opendsa-detail');
          await page.reload({ waitUntil: 'networkidle0' });
          await text('h1', provider[1].title);
          await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          await shot('phase7-standalone-mobile');
          await page.setViewport({ width: 1440, height: 1050 });
          await open(catalog);
          const paths = await page.$$eval('tr[data-catalog-record-id] .bundle-title-link', (links) =>
            links.map((link) => new URL(link.href).pathname));
          assert.equal(paths.length, provider.length);
          await Promise.all(paths.map(async (path, index) => {
            const response = await fetch(dockerOrigin + path);
            assert.equal(response.status, 200);
            const html = await response.text();
            assert.ok(html.includes(`href="${provider[index].url.replaceAll('&', '&amp;')}"`));
            assert.doesNotMatch(html, /id="bundleContentsHeading"|id="bundleParentsHeading"/);
          }));
      });

      await t.test(
        'homepage-to-exercise navigation uses real Content and supports reverse navigation and keyboard disclosure',
        async () => {
          const requests = [];
          page.on('request', (request) => {
            if (request.url().endsWith('/contents')) requests.push(request.url());
          });
          await open('/');
          await Promise.all([page.waitForNavigation(), page.click('.home-stat-card[href="/bundlecatalog/"]')]);
          await Promise.all([page.waitForNavigation(), page.click('[data-catalog-demonstration] .bundle-title-link')]);
          await text('.bundle-heading-type', 'Synthetic demonstration');
          assert.deepEqual(requests, []);
          assert.equal(await page.$$eval('.bundle-contents-chapter', (chapters) => chapters.length), 4);
          await shot('after-textbook');
          const chapterToggle = 'button[data-bundle-contents$="/stacks-chapter/contents"]';
          await page.focus(chapterToggle);
          await page.keyboard.press('Enter');
          await text('.bundle-contents-children', '1.1 Push and pop');
          await page.click('button[data-bundle-contents$="/stack-operations/contents"]');
          await text('.bundle-contents-list', 'Array-Based Stack Push Proficiency Exercise');
          assert.equal(requests.length, 2);
          assert.deepEqual(
            await page.$$eval('.bundle-contents-resource .bundle-contents-kind', (labels) =>
              labels.map((label) => label.textContent),
            ),
            ['Visualization', 'Exercise', 'Exercise'],
          );
          await shot('after-expanded');
          const chapterBranch = await page.$eval(chapterToggle, (control) => control.getAttribute('aria-controls'));
          await page.click(chapterToggle);
          assert.equal(await page.$eval('#' + chapterBranch, (branch) => branch.hidden), true);
          await page.click(chapterToggle);
          assert.equal(await page.$eval('#' + chapterBranch, (branch) => branch.hidden), false);
          assert.equal(requests.length, 2);
          await Promise.all([
            page.waitForNavigation(),
            page.click('[data-bundle-link][href^="/bundlecatalog/demo/stacks-chapter?"]'),
          ]);
          await text('h1', '1. Stacks');
          await text('.bundle-detail-card[aria-labelledby="bundleParentsHeading"]', 'Data Structures in Practice');
          await Promise.all([
            page.waitForNavigation(),
            page.click('[data-bundle-link][href^="/bundlecatalog/demo/stack-operations?"]'),
          ]);
          await text('h1', '1.1 Push and pop');
          await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle0' }),
            page.locator('a::-p-text(Array-Based Stack Push Proficiency Exercise)').click(),
          ]);
          assert.match(new URL(page.url()).pathname, /\/catalog\/item\/\d+$/);
          const sectionPath = catalog + 'demo/stack-operations';
          assert.equal(new URL(page.url()).searchParams.get('bundleOrigin'), sectionPath);
          await text('h1', 'Array-Based Stack Push Proficiency Exercise');
          await text('.catalog-item-container', 'https://opendsax.cs.vt.edu/OpenDSA/Exercises/List/AstackPushPRO.html');
          await text('[aria-labelledby="contentBundleParentsHeading"]', 'Recording and comparing traces');
          assert.equal(
            await page.$$eval('[aria-labelledby="contentBundleParentsHeading"] a', (links) => links.length),
            2,
          );
          await shot('after-exercise', false);
          await page.goBack({ waitUntil: 'networkidle0' });
          await text('h1', '1.1 Push and pop');
          await Promise.all([
            page.waitForNavigation(),
            page.locator('a::-p-text(Array-Based Stack Push Proficiency Exercise)').click(),
          ]);
          await Promise.all([
            page.waitForNavigation(),
            page.click('[aria-labelledby="contentBundleParentsHeading"] a[href$="/trace-notation"]'),
          ]);
          await text('h1', 'Recording and comparing traces');
          await text('[aria-labelledby="bundleParentsHeading"]', '1. Stacks');
          await text('[aria-labelledby="bundleParentsHeading"]', '2. Queues');
          await shot('08-reverse-appears-in');
          await open(`${catalog}demo/choosing-a-structure`);
          await text('[aria-labelledby="bundleReadingHeading"]', 'Use a stack when the newest item');
          assert.equal(await page.$('#bundleContentsHeading'), null);
        },
      );

      await t.test('book-level related materials open both independent collections', async () => {
        for (const [slug, format] of [
          ['lecture-slides', 'Presentation slides'],
          ['course-notes', 'Course notes'],
        ]) {
          await open(demo);
          assert.deepEqual(
            await page.$$eval('.bundle-detail-sidebar > section h2', (headings) =>
              headings.map((heading) => heading.textContent.trim()),
            ),
            ['Bundle details', 'Appears in'],
          );
          await text('.bundle-heading-type', 'Synthetic demonstration');
          await Promise.all([
            page.waitForNavigation(),
            page.click(`[data-bundle-tree] > [data-bundle-related] a[href^="${catalog}demo/${slug}?"]`),
          ]);
          await text('.bundle-heading-type', format);
          await text('.bundle-heading-type span:first-child', 'book');
          assert.equal(await page.$eval('[data-companion-return]', (link) => new URL(link.href).pathname), demo);
          await text('[aria-labelledby="bundleParentsHeading"]', 'No immediate parent Bundles');
          await text('[aria-labelledby="bundleSupportsHeading"]', 'Data Structures in Practice');
          await page.click('.bundle-contents-entry button');
          await page.waitForSelector('.bundle-contents-section');
          await shot(slug === 'lecture-slides' ? '05-presentation-slides' : '06-course-notes');
          await Promise.all([page.waitForNavigation(), page.click('.bundle-contents-section a')]);
          await text(
            '[aria-labelledby="bundleReadingHeading"]',
            slug === 'lecture-slides' ? 'Slide 1.' : 'An array-based stack',
          );
        }
      });

      await t.test(
        'explicit companion associations support scoped discovery, reverse navigation and restored textbook location',
        async () => {
          const demoURL = (slug) => `${catalog}demo/${slug}`;
          const associated = (scope, slug) =>
            `[aria-label="Related materials for ${scope}"] a[href^="${demoURL(slug)}?"]`;
          const stacks = 'button[data-bundle-contents$="/stacks-chapter/contents"]';
          const pushes = 'button[data-bundle-contents$="/stack-operations/contents"]';
          const queues = 'button[data-bundle-contents$="/queues-chapter/contents"]';
          const notes = associated('1.1 Push and pop', 'notes-linear');
          await page.setViewport({ width: 1440, height: 760 });
          await open(demo);
          const bookSlides = new URL(
            await page.$eval(associated('Data Structures in Practice', 'lecture-slides'), (link) => link.href),
          );
          assert.equal(bookSlides.pathname, demoURL('lecture-slides'));
          assert.equal(bookSlides.searchParams.get('bundleOrigin'), demo);

          await page.click(stacks);
          await page.waitForSelector(pushes);
          await page.click(pushes);
          await text('.bundle-contents-list', 'Array-Based Stack Push Proficiency Exercise');
          await page.click(queues);
          await page.waitForSelector(associated('2.1 Enqueue and dequeue', 'notes-linear'));
          assert.equal(await page.$('[aria-label="Related materials for 4. Sorting"]'), null);
          const relatedLabels = await page.$$eval('.bundle-related-label', (labels) =>
            labels.map((label) => label.textContent.trim()),
          );
          assert.ok(relatedLabels.length > 1 && relatedLabels.every((label) => label === 'Related materials'));
          const scroll = await page.$eval(notes, async (link) => {
            window.scrollTo({ top: window.scrollY + link.getBoundingClientRect().top - 140, behavior: 'instant' });
            await new Promise((resolve) => requestAnimationFrame(resolve));
            return window.scrollY;
          });
          assert.ok(scroll > 100);
          await shot('01-textbook-with-scoped-materials');
          await Promise.all([page.waitForNavigation(), page.click(notes)]);
          await text('h1', 'Stack and queue invariants');
          await text('.bundle-heading-type', 'Course notes');
          await text('[data-companion-return] + span', '1.1 Push and pop');
          assert.deepEqual(new URL(page.url()).searchParams.getAll('bundleTrail'), [
            demo,
            demoURL('stacks-chapter'),
            demoURL('stack-operations'),
          ]);
          const supported = await page.$$eval('[aria-labelledby="bundleSupportsHeading"] a', (links) =>
            links.map((link) => link.textContent),
          );
          assert.deepEqual(supported, [
            '1.1 Push and pop',
            '2.1 Enqueue and dequeue',
            'Recording and comparing traces',
          ]);
          await text('[aria-labelledby="bundleParentsHeading"]', '1. Structure invariants');
          assert.doesNotMatch(
            await page.$eval('[aria-labelledby="bundleParentsHeading"]', (region) => region.textContent),
            /Push and pop/,
          );
          await shot('02-section-course-notes');

          await Promise.all([page.waitForNavigation(), page.click('[data-companion-return]')]);
          await page.waitForFunction(
            (toggles, savedScroll) =>
              toggles.every((selector) => document.querySelector(selector)?.getAttribute('aria-expanded') === 'true') &&
              Math.abs(window.scrollY - savedScroll) < 5,
            {},
            [stacks, pushes, queues],
            scroll,
          );
          await shot('03-return-to-originating-tree', false);

          const chapterSlides = associated('1. Stacks', 'slides-stacks');
          await Promise.all([page.waitForNavigation(), page.click(chapterSlides)]);
          await text('h1', 'Stack operations slides');
          await text('.bundle-heading-type', 'Presentation slides');
          await text('[aria-labelledby="bundleSupportsHeading"]', '1. Stacks');
          await text('[aria-labelledby="bundleSupportsHeading"]', '1.1 Push and pop');
          const sourceView = new URL(page.url()).searchParams.get('bundleReturnView');
          await page.reload({ waitUntil: 'networkidle0' });
          assert.equal(new URL(page.url()).searchParams.get('bundleReturnView'), sourceView);
          const returnView = await page.$eval('[data-companion-return]', (link) =>
            new URL(link.href).searchParams.get('bundleView'),
          );
          assert.ok(sourceView);
          assert.notEqual(await page.evaluate(() => history.state.bundleView), sourceView);
          assert.equal(returnView, sourceView);
          await shot('04-chapter-lecture-slides');
          await page.goBack({ waitUntil: 'domcontentloaded' });
          const queueNotes = associated('2.1 Enqueue and dequeue', 'notes-linear');
          await page.waitForSelector(queueNotes);
          await Promise.all([page.waitForNavigation(), page.click(queueNotes)]);
          await text('[data-companion-return] + span', '2.1 Enqueue and dequeue');

          const reverse = `[aria-labelledby="bundleSupportsHeading"] a[href="${demoURL('stack-operations')}"]`;
          await Promise.all([page.waitForNavigation(), page.click(reverse)]);
          await text('h1', '1.1 Push and pop');
          await page.waitForSelector(notes);
          assert.ok(await page.$('.bundle-contents-resource a[href^="/catalog/item/973?"]'));

          const forged = new URLSearchParams([
            ['bundleTrail', demo],
            ['bundleTrail', demoURL('sorting-chapter')],
            ['bundleTrail', demoURL('quicksort')],
            ['bundleOrigin', demo],
          ]);
          const response = await fetch(`${dockerOrigin}${demoURL('notes-linear')}?${forged}`, { redirect: 'manual' });
          assert.equal(response.status, 200);
          assert.doesNotMatch(await response.text(), /data-companion-return/);
          await page.setViewport({ width: 1440, height: 1050 });
        },
      );

      await t.test('explicit return, browser Back and new tabs restore the originating tree and scroll', async () => {
        await page.setViewport({ width: 1440, height: 720 });
        await open(demo);
        await page.click('#bundleExpandAll');
        await text('#bundleTreeStatus', 'Finished expanding contents');
        const count = await page.$$eval('[data-bundle-contents]', (toggles) => toggles.length);
        assert.equal(count, 12);
        const section = 'button[data-bundle-contents$="/stack-operations/contents"]';
        const controls = await page.$eval(section, (toggle) => toggle.getAttribute('aria-controls'));
        const resource = `#${controls} [data-bundle-link][href^="/catalog/item/973?"]`;
        const scroll = await page.$eval(resource, async (link) => {
          window.scrollTo({ top: window.scrollY + link.getBoundingClientRect().top - 125, behavior: 'instant' });
          await new Promise((resolve) => requestAnimationFrame(resolve));
          return window.scrollY;
        });
        assert.ok(scroll > 100);
        const openResource = async () => {
          await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.click(resource)]);
          await text('h1', 'Array-Based Stack Push Proficiency Exercise');
          const url = new URL(page.url());
          assert.deepEqual(url.searchParams.getAll('bundleTrail'), [
            demo,
            `${catalog}demo/stacks-chapter`,
            `${catalog}demo/stack-operations`,
          ]);
          assert.equal(url.searchParams.get('bundleOrigin'), demo);
        };
        const restored = (tab) =>
          tab.waitForFunction(
            (expandedCount, expectedScroll) =>
              document.querySelectorAll('button[data-bundle-contents][aria-expanded="true"]').length ===
                expandedCount && Math.abs(window.scrollY - expectedScroll) < 5,
            {},
            count,
            scroll,
          );

        await openResource();
        await shot('after-exercise', false);
        await Promise.all([
          page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
          page.click('[data-back-to-bundle]'),
        ]);
        await restored(page);
        await shot('after-return', false);
        await openResource();
        await page.goBack({ waitUntil: 'domcontentloaded' });
        await restored(page);

        const popupSelector = `#${await page.$eval(section, (toggle) => toggle.getAttribute('aria-controls'))} [data-bundle-new-tab][href^="/catalog/item/973?"]`;
        const [target] = await Promise.all([
          page.browser().waitForTarget((target) => target.url().startsWith(browserOrigin + '/catalog/item/973?')),
          page.click(popupSelector),
        ]);
        const popup = await target.page();
        try {
          await popup.waitForSelector('[data-back-to-bundle]');
          assert.equal(new URL(page.url()).pathname, demo);
          await Promise.all([
            popup.waitForNavigation({ waitUntil: 'domcontentloaded' }),
            popup.click('[data-back-to-bundle]'),
          ]);
          await restored(popup);
        } finally {
          await popup.close();
        }

        await page.click('#bundleCollapseAll');
        assert.equal(await page.$$eval('[data-bundle-contents][aria-expanded="true"]', (nodes) => nodes.length), 0);
      });

      await t.test(
        'shared resources distinguish exact relationship paths and direct access rejects forged origins',
        async () => {
          const section = `${catalog}demo/trace-notation`;
          for (const chapter of ['stacks-chapter', 'queues-chapter']) {
            const chapterPath = `${catalog}demo/${chapter}`;
            const path = new URLSearchParams([
              ['bundleTrail', demo],
              ['bundleTrail', chapterPath],
              ['bundleTrail', section],
            ]);
            await open(`${section}?${path}`);
            await Promise.all([
              page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
              page.click('[data-bundle-link][href^="/catalog/item/973?"]'),
            ]);
            const context = new URL(page.url()).searchParams;
            assert.deepEqual(context.getAll('bundleTrail'), [demo, chapterPath, section]);
            const back = await page.$eval('[data-back-to-bundle]', (link) =>
              new URL(link.href).searchParams.getAll('bundleTrail'),
            );
            assert.deepEqual(back, [demo, chapterPath, section]);
          }
          const attempts = [
            '',
            '?bundleOrigin=https://example.invalid&bundleTrail=https://example.invalid',
            `?bundleOrigin=${section}&bundleTrail=${catalog}demo/sorting-chapter&bundleTrail=${section}`,
            `?bundleOrigin=${catalog}demo/stack-operations&bundleTrail=${catalog}demo/queue-operations`,
          ];
          for (const query of attempts) {
            const response = await fetch(dockerOrigin + '/catalog/item/973' + query, { redirect: 'manual' });
            assert.equal(response.status, 200);
            const html = await response.text();
            assert.match(html, /href="\/catalog">← Content Catalog/);
            assert.doesNotMatch(html, /contentBundleParentsHeading|\(Prototype\)/);
            assert.doesNotMatch(html, /data-back-to-bundle/);
          }
          await open('/catalog/item/973');
          await shot('after-direct-exercise', false);
        },
      );

      await t.test('mobile scroll stays within the table and existing public catalogs render records', async () => {
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await open(`${catalog}?itemsPerPage=10`);
        await text('#recordCount', 'Showing 1–10 of 12 results');
        const layout = await page.$eval('.catalog-table-scroll', (table) => ({
          pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
          tableOverflow: table.scrollWidth > table.clientWidth,
        }));
        assert.deepEqual(layout, { pageOverflow: false, tableOverflow: true });
        await shot('07-mobile-catalog');
        await page.$eval('.catalog-table-scroll', (table) => { table.scrollLeft = table.scrollWidth; });
        await page.click('tr[data-catalog-record-id] .catalog-row-actions-toggle');
        await page.waitForSelector('.dropdown-menu.show [download]', { visible: true });
        await page.keyboard.press('Escape');
        await open(demo);
        await page.click('button[data-bundle-contents$="/queues-chapter/contents"]');
        await text('.bundle-contents-list', 'Enqueue and dequeue');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await shot('09-mobile-detail');
        await page.setViewport({ width: 1440, height: 1050 });
        for (const path of ['/catalog/', '/toolcatalog/', '/datasetcatalog/']) {
          await open(path);
          await page.waitForSelector('tbody tr td a');
        }
      });
    });
  },
);
