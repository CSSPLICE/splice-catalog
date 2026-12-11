import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { once } from 'node:events';
import express from 'express';
import puppeteer from 'puppeteer';
import { AppDataSource } from '../src/db/data-source.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { slc_tools_catalog } from '../src/db/entities/SLCToolsCatalog.ts';
import { dataset_catalog } from '../src/db/entities/DatasetCatalog.ts';
import { ViewController } from '../src/controllers/ViewController.ts';
import { CatalogController } from '../src/controllers/CatalogController.ts';
import { ToolsCatalogController } from '../src/controllers/ToolsCatalogController.ts';
import { DatasetCatalogController } from '../src/controllers/DatasetCatalogController.ts';
import { catalogRenderHelpers } from '../src/utils/catalogRendering.ts';
import { normalizeCatalogItem } from '../src/utils/catalogSearch.ts';
import { catalogCollectionReturnPath } from '../src/utils/catalogNavigation.ts';
import { checkRole } from '../src/middleware/middleware.ts';
import { requireCatalogMutation } from '../src/middleware/catalogMutation.ts';

const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const cache = resolve('node_modules/.cache/usage-dashboard');
const catalogs = [
  { key: 'content', path: '/catalog', model: slc_item_catalog, label: 'Content Catalog' },
  { key: 'tools', path: '/toolcatalog', model: slc_tools_catalog, label: 'Tools Catalog', ack: 'DELETE TOOLS CATALOG' },
  {
    key: 'datasets',
    path: '/datasetcatalog',
    model: dataset_catalog,
    label: 'Dataset Catalog',
    ack: 'DELETE DATASET CATALOG',
  },
];
const fixture = (id) => ({
  id,
  catalog_type: 'SLCItem',
  persistentID: `urn:pagination:${id}`,
  title: id > 10 && id <= 20 ? `Tall record ${id} `.repeat(15) : `Record ${id}`,
  platform_name: id > 10 && id <= 20 ? `Tall tool ${id} `.repeat(15) : `Tool ${id}`,
  description: 'Fixture description',
  iframe_url: '/resource',
  url: '/resource',
  resource_url: '/resource',
  features: ['Practice'],
  keywords: ['Trees'],
  author: ['Author'],
  institution: ['University'],
  natural_language: ['English'],
  programming_language: ['Java'],
  protocol: [],
  protocol_url: [],
  data_standard: 'CSV',
  publisher: 'Example publisher',
  data_collection_end_date: '2025',
});

test(
  'shared pagination: all catalogs, roles, large registries, navigation, selection and layouts',
  {
    skip:
      !existsSync(chrome) || !existsSync(cache + '/bootstrap.min.css') ? 'Requires Chrome and cached Bootstrap' : false,
    timeout: 180000,
  },
  async (t) => {
    let rows,
      server,
      browser,
      base,
      refreshFailure = false;
    let usage = [],
      attempts = [],
      reads = 0,
      pendingPlan;
    const originalURL = process.env.baseURL;
    const originals = Object.fromEntries(
      ['getRepository', 'initialize', 'createQueryRunner'].map((k) => [k, AppDataSource[k]]),
    );
    const reset = (length = 123) => {
      rows = Array.from({ length }, (_, i) => fixture(i + 1));
      usage = [];
      attempts = [];
      refreshFailure = false;
      pendingPlan = null;
    };
    reset();
    AppDataSource.initialize = AppDataSource.createQueryRunner = () => {
      throw new Error('Real database forbidden');
    };
    AppDataSource.getRepository = (model) => ({
      find: async (options) => {
        assert.ok([slc_tools_catalog, dataset_catalog].includes(model));
        assert.deepEqual(options, { order: { id: 'ASC' } });
        return rows;
      },
      findOneBy: async ({ id }) => rows.find((row) => row.id === id) || null,
    });
    try {
      const app = express();
      app.set('views', resolve('src/views'));
      app.set('view engine', 'ejs');
      Object.assign(app.locals, catalogRenderHelpers);
      app.use(express.json());
      app.use((req, res, next) => {
        const role = req.get('x-fixture-role') || 'guest';
        req.oidc = {
          isAuthenticated: () => role !== 'guest',
          user: role === 'guest' ? undefined : { sub: 'fixture-admin', nickname: role, 'https://roles': [role] },
        };
        Object.assign(res.locals, { user: req.oidc.user || null, isAdmin: role === 'admin', showLoginButton: false });
        next();
      });
      const view = new ViewController(),
        content = new CatalogController(),
        tools = new ToolsCatalogController(),
        datasets = new DatasetCatalogController();
      app.get('/search/results', (req, res) => {
        reads++;
        res.json({
          results: rows.map(normalizeCatalogItem),
          scope: { complete: true, count: rows.length, criteria: {} },
        });
      });
      for (const catalog of catalogs) {
        app.get(catalog.path, (req, res) => {
          reads++;
          if (refreshFailure) return res.sendStatus(503);
          if (catalog.key === 'tools') return view.toolView(req, res);
          if (catalog.key === 'datasets') return view.datasetCatalogView(req, res);
          res.render('pages/search', {
            title: 'Content Catalog',
            results: rows,
            query: '',
            filterSections: [],
            selectedFilters: {},
          });
        });
        app.get(catalog.path + '/item/:id', (req, res) =>
          catalog.key === 'tools'
            ? view.toolItemView(req, res)
            : catalog.key === 'datasets'
              ? view.datasetItemView(req, res)
              : content.getCatalogItemByID(req, res),
        );
        app.get(catalog.path + '/item/:id/edit', checkRole('admin'), (req, res) =>
          catalog.key === 'tools'
            ? tools.editTool(req, res)
            : catalog.key === 'datasets'
              ? datasets.editDataset(req, res)
              : content.editCatalogItem(req, res),
        );
        app.post(
          catalog.path + '/item/:id/update',
          checkRole('admin'),
          requireCatalogMutation('Update'),
          (req, res) => {
            attempts.push({ kind: 'update', body: req.body });
            Object.assign(
              rows.find((row) => row.id === Number(req.params.id)),
              req.body,
            );
            res.json({ success: true, saved: true, id: Number(req.params.id), changed: true, searchSynced: true });
          },
        );
        app.post(
          catalog.path + '/bulk-delete/preview',
          checkRole('admin'),
          requireCatalogMutation('Deletion'),
          (req, res) => {
            attempts.push({ kind: 'preview', body: req.body });
            const ids = [...req.body.ids].sort((a, b) => a - b);
            pendingPlan = {
              success: true,
              catalog: catalog.label,
              scope: 'selected',
              ids,
              count: ids.length,
              canExecute: true,
              confirmationToken: 'a'.repeat(43),
              expiresAt: new Date(Date.now() + 300000).toISOString(),
              requiredAcknowledgement: ids.length === rows.length ? catalog.ack : null,
            };
            res.json(pendingPlan);
          },
        );
        app.post(
          catalog.path + '/bulk-delete/execute',
          checkRole('admin'),
          requireCatalogMutation('Deletion'),
          (req, res) => {
            attempts.push({ kind: 'execute', body: req.body });
            assert.equal(req.body.confirmationToken, pendingPlan.confirmationToken);
            if (pendingPlan.requiredAcknowledgement)
              assert.equal(req.body.acknowledgement, pendingPlan.requiredAcknowledgement);
            rows = rows.filter((row) => !pendingPlan.ids.includes(row.id));
            res.json({
              success: true,
              deleted: true,
              catalog: catalog.label,
              ids: pendingPlan.ids,
              count: pendingPlan.count,
            });
          },
        );
      }
      app.post('/usage/:event', (req, res) => {
        usage.push(req.params.event);
        res.sendStatus(201);
      });
      app.get('/resource', (req, res) => res.send('Fixture resource'));
      app.get('/favicon.ico', (req, res) => res.sendStatus(204));
      app.use(express.static(resolve('src/public')));
      server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      base = `http://127.0.0.1:${server.address().port}`;
      process.env.baseURL = base;
      browser = await puppeteer.launch({ executablePath: chrome, headless: true });
      const page = await browser.newPage(),
        errors = [];
      page.setDefaultTimeout(5000);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
      await page.setRequestInterception(true);
      page.on('request', (request) => {
        if (request.url().startsWith(base)) return request.continue();
        const name = request.url().includes('/css/bootstrap.min.css')
          ? 'bootstrap.min.css'
          : request.url().includes('/js/bootstrap.bundle.min.js')
            ? 'bootstrap.bundle.min.js'
            : null;
        if (!name) return request.abort();
        return request.respond({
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
      const open = async (catalog, role = 'admin', query = '', width = 1440) => {
        await page.setViewport({ width, height: 900, isMobile: width < 600, hasTouch: width < 600 });
        await page.setExtraHTTPHeaders({ 'x-fixture-role': role });
        await page.goto(base + catalog.path + query, { waitUntil: 'load' });
        await page.waitForSelector('.pagination[aria-busy="false"]');
        await page.waitForFunction(
          (n) => document.getElementById('recordCount').textContent.endsWith(`of ${n} results`),
          {},
          rows.length,
        );
      };
      const go = async (number) => {
        await page.$eval(
          '#catalogPageInput',
          (input, value) => {
            input.value = String(value);
            input.dispatchEvent(new Event('input', { bubbles: true }));
          },
          number,
        );
        await page.focus('#catalogPageInput');
        await page.keyboard.press('Enter');
      };
      const selected = () => page.$eval('#catalogBulkDeleteLabel', (n) => Number(n.textContent.match(/\d+/)[0]));
      const rowNumbers = () =>
        page.$$eval('tbody [data-catalog-row-number], tbody tr > td', (nodes) => {
          const marked = nodes.filter((n) => n.hasAttribute('data-catalog-row-number'));
          if (marked.length) return marked.map((n) => Number(n.textContent));
          return [...document.querySelectorAll('tbody tr')].map((row) =>
            Number(row.cells[document.getElementById('catalogSelectPage') ? 1 : 0].textContent),
          );
        });
      let referenceStyle;
      for (const catalog of catalogs) {
        for (const role of ['guest', 'contributor', 'admin'])
          await t.test(`${catalog.key}: ${role}, 0/1/24/25/26/123 records and exact default`, async () => {
            for (const length of [0, 1, 24, 25, 26, 123]) {
              reset(length);
              await open(catalog, role);
              assert.equal(await page.$eval('#itemsPerPage', (n) => n.value), '25');
              assert.deepEqual(await page.$$eval('#itemsPerPage option', (nodes) => nodes.map((n) => n.value)), [
                '10',
                '25',
                '50',
                '100',
              ]);
              assert.equal(
                await page.$eval('#recordCount', (n) => n.textContent),
                `Showing ${length ? 1 : 0}–${Math.min(25, length)} of ${length} results`,
              );
              if (length)
                assert.deepEqual(
                  await rowNumbers(),
                  Array.from({ length: Math.min(25, length) }, (_, i) => i + 1),
                );
              assert.equal(
                (await page.$$eval('.catalog-row-edit', (n) => n.length)) > 0,
                role === 'admin' && length > 0,
              );
              assert.equal((await page.$('#catalogSelectPage')) !== null, role === 'admin');
              assert.equal(await page.$eval('[data-page-action="first"]', (n) => n.disabled), true);
              assert.equal(await page.$eval('[data-page-action="next"]', (n) => n.disabled), length <= 25);
              assert.deepEqual(usage, []);
              assert.deepEqual(attempts, []);
            }
          });
        await t.test(`${catalog.key}: every page control, size, URL, row identity and zero false events`, async () => {
          reset();
          await open(catalog, 'admin', '?page=999&itemsPerPage=10#records');
          assert.deepEqual(await rowNumbers(), [121, 122, 123]);
          const before = reads;
          if (catalog.key !== 'content')
            await page.evaluate(() => {
              window.originalLastRow = document.querySelector('tbody tr');
            });
          await page.click('[data-page-action="first"]');
          await page.click('[data-page-action="next"]');
          assert.equal((await rowNumbers())[0], 11);
          await page.click('[data-page-action="previous"]');
          await go(7);
          assert.deepEqual(
            await page.$$eval('[data-page-number]', (n) => n.map((n) => Number(n.textContent))),
            [1, 5, 6, 7, 8, 9, 13],
          );
          assert.equal(await page.$$('.ellipsis').then((n) => n.length), 2);
          for (const bad of ['0', '14', '1e1', '2.5', '-1', 'bad', '9007199254740992']) {
            const url = page.url();
            await go(bad);
            assert.equal(page.url(), url);
            assert.equal(await page.$eval('#catalogPageInput', (n) => n.getAttribute('aria-invalid')), 'true');
          }
          await page.click('[data-page-number="5"]');
          for (const size of ['10', '25', '50', '100']) {
            await page.select('#itemsPerPage', size);
            assert.equal((await rowNumbers()).length, Number(size));
            assert.equal((await rowNumbers())[0], 1);
            await page.click('[data-page-action="last"]');
            assert.equal((await rowNumbers()).at(-1), 123);
            assert.equal(await page.$eval('[data-page-action="next"]', (n) => n.disabled), true);
            assert.equal(new URL(page.url()).hash, '#records');
          }
          assert.equal(reads, before, 'paging does not refetch catalogs or search results');
          if (catalog.key !== 'content') {
            await page.select('#itemsPerPage', '10');
            await page.click('[data-page-action="last"]');
            assert.equal(
              await page.evaluate(() => window.originalLastRow === document.querySelector('tbody tr')),
              true,
            );
            await page.select('#itemsPerPage', '100');
            await page.click('[data-page-action="last"]');
          }

          assert.deepEqual(usage, []);
          assert.deepEqual(attempts, []);
          await page.reload({ waitUntil: 'load' });
          assert.equal((await rowNumbers())[0], 101);
          assert.equal(await page.$eval('#itemsPerPage', (n) => n.value), '100');
          for (const invalid of ['1e2', '50.0', '0', '500']) {
            await open(catalog, 'guest', '?itemsPerPage=' + invalid + '&page=-1');
            assert.equal(await page.$eval('#itemsPerPage', (n) => n.value), '25');
            assert.equal((await rowNumbers())[0], 1);
          }
        });
        await t.test(
          `${catalog.key}: off-page selections survive and page deselection preserves other pages`,
          async () => {
            reset();
            await open(catalog);
            await page.click('#catalogSelectPage');
            assert.equal(await selected(), 25);
            await page.click('[data-page-action="next"]');
            await page.click('.catalog-select-record');
            assert.equal(await selected(), 26);
            await page.click('[data-page-action="first"]');
            await page.click('#catalogSelectPage');
            assert.equal(await selected(), 1);
            await page.click('[data-page-action="next"]');
            assert.equal(await page.$eval('.catalog-select-record', (n) => n.checked), true);
            await page.select('#itemsPerPage', '10');
            assert.equal(await selected(), 1);
            await go(3);
            assert.equal(await page.$eval('[data-record-id="26"]', (n) => n.checked), true);
            await page.click('#catalogSelectMatching');
            assert.equal(await selected(), 123);
            await page.select('#itemsPerPage', '50');
            assert.equal(await selected(), 123);
            await page.click('[data-page-action="last"]');
            assert.equal(await page.$$eval('.catalog-select-record', (n) => n.every((n) => n.checked)), true);
            assert.deepEqual(usage, []);
            assert.deepEqual(attempts, []);
          },
        );
        await t.test(`${catalog.key}: edit, detail and validated return context`, async () => {
          reset();
          await open(catalog, 'admin', '?itemsPerPage=10&page=4#records');
          const listURL = new URL(page.url());
          const context = listURL.pathname + listURL.search + listURL.hash;
          const edit = await page.$eval('.catalog-row-edit', (n) => n.href);
          assert.equal(new URL(edit).searchParams.get('returnTo'), context);
          await page.goto(edit, { waitUntil: 'load' });
          assert.equal(
            await page.$eval(
              '#catalogEditCancel',
              (n) => new URL(n.href).pathname + new URL(n.href).search + new URL(n.href).hash,
            ),
            context,
          );
          await page.click('#catalogEditCancel');
          await page.waitForSelector('[data-page-number="4"].active');
          await page.click('tbody .catalog-row-actions-toggle');
          await page.waitForSelector('tbody .dropdown-menu.show .catalog-row-edit');
          await page.click('tbody .dropdown-menu.show .catalog-row-edit');
          await page.waitForSelector('#catalogEditForm');
          await page.waitForFunction(() => !document.getElementById('catalogEditSave').disabled);
          await page.$eval('#edit-description', (input) => {
            input.value = 'Updated from paginated editor';
            input.dispatchEvent(new Event('input', { bubbles: true }));
          });
          await page.click('#catalogEditSave');
          await page.waitForSelector('[data-page-number="4"].active');
          assert.equal(new URL(page.url()).pathname + new URL(page.url()).search + new URL(page.url()).hash, context);
          assert.deepEqual(attempts.at(-1), { kind: 'update', body: { description: 'Updated from paginated editor' } });
          assert.deepEqual(usage, []);

          await page.click('tbody a[data-usage-entry-click]');
          await page.waitForSelector('main, .catalog-item-container');
          const backlink = await page.$eval(
            'a',
            () => [...document.querySelectorAll('a')].find((n) => n.textContent.includes('←')).href,
          );
          assert.equal(new URL(backlink).pathname + new URL(backlink).search + new URL(backlink).hash, context);
          await page.click('.catalog-item-edit');
          await page.waitForSelector('#catalogEditForm');
          await page.click('#catalogEditCancel');
          await page.waitForSelector('.catalog-item-edit');
          await page.goto(base + catalog.path + '/item/31?returnTo=' + encodeURIComponent('//evil.test'), {
            waitUntil: 'load',
          });
          assert.equal(
            await page.$eval(
              'a',
              () => new URL([...document.querySelectorAll('a')].find((n) => n.textContent.includes('←')).href).pathname,
            ),
            catalog.path,
          );
          assert.equal(catalogCollectionReturnPath('/admin', catalog.key), catalog.path);
        });
        if (catalog.key !== 'content')
          await t.test(
            `${catalog.key}: authoritative whole-catalog preview, off-page names, clamping and failed refresh`,
            async () => {
              reset();
              await open(catalog);
              await page.click('#catalogSelectPage');
              await page.click('#catalogSelectMatching');
              await page.click('#catalogBulkDelete');
              await page.waitForFunction(
                () => document.getElementById('catalogBulkConfirmationStatus').textContent === 'Selection verified.',
              );
              assert.equal(attempts[0].body.ids.length, 123);
              assert.match(
                await page.$eval('#catalogSelectedRecordsList', (n) => n.textContent),
                catalog.key === 'tools' ? /Tool 123 — ID: 123/ : /Record 123 — ID: 123/,
              );
              assert.equal(await page.$eval('#catalogDeleteConfirm', (n) => n.disabled), true);
              assert.equal(await page.$eval('#itemsPerPage', (n) => n.disabled), true);
              await page.type('#catalogBulkAcknowledgementInput', catalog.ack);
              await page.click('#catalogDeleteConfirm');
              await page.waitForFunction(
                () => document.getElementById('recordCount').textContent === 'Showing 0–0 of 0 results',
              );
              assert.equal(attempts.filter((a) => a.kind === 'execute').length, 1);
              assert.equal(await selected(), 0);
              reset(26);
              await open(catalog, 'admin', '?page=2');
              await page.click('.catalog-select-record');
              await page.click('#catalogBulkDelete');
              await page.waitForFunction(() => !document.getElementById('catalogDeleteConfirm').disabled);
              await page.click('#catalogDeleteConfirm');
              await page.waitForFunction(
                () => document.getElementById('recordCount').textContent === 'Showing 1–25 of 25 results',
              );
              assert.equal(new URL(page.url()).searchParams.has('page'), false);
              reset(26);
              await open(catalog, 'admin', '?page=2');
              await page.click('.catalog-select-record');
              await page.click('#catalogBulkDelete');
              await page.waitForFunction(() => !document.getElementById('catalogDeleteConfirm').disabled);
              refreshFailure = true;
              await page.click('#catalogDeleteConfirm');
              await page.waitForFunction(() => !document.getElementById('catalogBulkRefreshSection').hidden);
              assert.equal(await page.$eval('#catalogBulkDelete', (n) => n.disabled), true);
              assert.equal(await page.$eval('[data-page-action="first"]', (n) => n.disabled), true);
              refreshFailure = false;
              await page.click('#catalogBulkRefresh');
              await page.waitForFunction(
                () => document.getElementById('recordCount').textContent === 'Showing 1–25 of 25 results',
              );
              assert.equal(attempts.filter((a) => a.kind === 'execute').length, 1);
              assert.deepEqual(usage, []);
            },
          );
        await t.test(
          `${catalog.key}: matching desktop/mobile styling, scroll stability, focus and screenshots`,
          async () => {
            for (const width of [1440, 390, 320]) {
              for (const anchoring of ['auto', 'none']) {
                reset();
                await open(catalog, 'admin', '?itemsPerPage=10', width);
                await page.evaluate((value) => {
                  document.documentElement.style.overflowAnchor = value;
                }, anchoring);
                const style = await page.$eval('[data-page-action="next"]', (n) => {
                  const s = getComputedStyle(n);
                  return [s.fontFamily, s.fontSize, s.padding, s.color, s.borderRadius, s.minHeight];
                });
                referenceStyle ??= style;
                assert.deepEqual(style, referenceStyle);
                await page.$eval('.pagination', (n) => n.scrollIntoView({ block: 'end', behavior: 'instant' }));
                const before = await page.$eval('.pagination', (n) => n.getBoundingClientRect().top);
                if (width < 600) await page.tap('[data-page-action="next"]');
                else await page.click('[data-page-action="next"]');
                const after = await page.$eval('.pagination', (n) => n.getBoundingClientRect().top);
                assert.ok(Math.abs(before - after) < 2, `${catalog.key}/${width}: ${before} -> ${after}`);
                await page.focus('[data-page-action="previous"]');
                await page.keyboard.press('Enter');
                assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-current')), 'page');
                await go(13);
                await page.click('[data-page-action="first"]');
                assert.equal(
                  await page.evaluate(() => document.querySelector('.pagination').contains(document.activeElement)),
                  true,
                );
                assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                assert.equal(
                  await page.$$eval('.pagination button', (nodes) =>
                    nodes.every((n) => n.getBoundingClientRect().height >= 44),
                  ),
                  true,
                );
              }
              await go(7);
              mkdirSync('/tmp/splice-pagination', { recursive: true });
              await page.screenshot({ path: `/tmp/splice-pagination/${catalog.key}-${width}.png`, fullPage: true });
            }
          },
        );
      }
      assert.deepEqual(errors, []);
      await page.close();
    } finally {
      Object.assign(AppDataSource, originals);
      if (originalURL === undefined) delete process.env.baseURL;
      else process.env.baseURL = originalURL;
      if (browser) await browser.close();
      if (server)
        await new Promise((done) => {
          server.close(done);
          server.closeAllConnections();
        });
    }
  },
);
