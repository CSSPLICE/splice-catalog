import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import formidable from 'express-formidable';
import puppeteer from 'puppeteer';

const root = resolve('.');
const resourceId = 'slc_item_catalog';
const listPath = `/admin/resources/${resourceId}`;

test(
  'Content reference list uses native paged API, actions, filters and responsive presentation',
  { timeout: 180000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'splice-list-test-')));
    process.env.ADMIN_JS_TMP_DIR = directory;
    process.env.NODE_ENV = 'production';
    let browser, server;
    try {
      const { default: AdminJS, ApiController, Router } = await import('adminjs');
      const { default: AdminJSExpress, buildAssets, buildRoutes } = await import('@adminjs/express');
      const { componentsBundler, generateUserComponentEntry } = await import('adminjs/bundler');
      const { AppDataSource } = await import('../src/db/data-source.ts');
      const { slc_item_catalog: model } = await import('../src/db/entities/SLCItemCatalog.ts');
      await AppDataSource.buildMetadatas();
      AppDataSource.createQueryRunner = () => {
        throw new Error('Real database access forbidden');
      };
      const titles = [
        '2D Arrays Review Questions',
        '3-Satisfiability Proficiency Exercise',
        'A Heap Example',
        'Abstract Data Types Overview',
        'Binary Search Tree Exercise',
        'Command Line Basics (rm / rmdir)',
        'Inserting into a Sorted List',
        'Point Primitives vs Reference Concepts — a detailed guide to memory',
        'Local Heap Initialization (ptr42)',
      ];
      const license = 'https://github.com/OpenDSA/OpenDSA/blob/master/LICENSE-and-complete-license-metadata.txt';
      const rows = Array.from({ length: 107 }, (_, index) => ({
        id: 10001 + index,
        persistentID: `https://example.test/content/${index + 1}`,
        title: titles[index % titles.length],
        platform_name: index % 2 ? 'OpenDSA' : 'SPLICE',
        license: index % 3 ? 'CC BY 4.0' : license,
        description: 'Complete authorized description',
        iframe_url: `https://example.test/embed/${index + 1}`,
        catalog_type: 'SLCItemCatalog',
      }));
      const queries = [];
      const matching = (where = {}) =>
        rows.filter((row) =>
          Object.entries(where).every(([key, value]) =>
            value?.type === 'like'
              ? String(row[key]).includes(value.value.slice(1, -1))
              : String(row[key]) === String(value),
          ),
        );
      model.find = async (options = {}) => {
        queries.push(options);
        const [key, direction] = Object.entries(options.order || { id: 'ASC' })[0];
        return matching(options.where)
          .sort(
            (a, b) =>
              String(a[key]).localeCompare(String(b[key]), undefined, { numeric: true }) *
              (direction === 'DESC' ? -1 : 1),
          )
          .slice(options.skip || 0, (options.skip || 0) + options.take)
          .map((row) => Object.assign(new model(), row));
      };
      model.count = async (options = {}) => matching(options.where).length;
      model.findOneBy = async (where) => {
        const row = matching(where)[0];
        return row ? Object.assign(new model(), row) : null;
      };
      // Exercise the real public route/controller ID mapping and safe return policy.
      const publicQueries = [],
        catalogRequests = [];
      AppDataSource.getRepository = (entity) => {
        return {
          metadata: AppDataSource.getMetadata(entity),
          findOneBy: async (where) => {
            assert.equal(entity, model);
            publicQueries.push(where);
            return rows.find((row) => row.id === where.id) || null;
          },
        };
      };
      const { default: catalogRoutes } = await import('../src/routes/catalog.ts');
      let admin;
      const original = AdminJSExpress.buildRouter;
      AdminJSExpress.buildRouter = (configured) => {
        admin = configured;
        return express.Router();
      };
      try {
        (await import('../src/admin-panel/adminjs-setup.ts')).setup();
      } finally {
        AdminJSExpress.buildRouter = original;
      }
      const resource = admin.findResource(resourceId),
        api = new ApiController({ admin });
      await t.test(
        'approved catalogs, validation and aliases opt in; native handlers, metadata and authorization remain intact',
        async () => {
          assert.equal(admin.resources.length, 11);
          assert.deepEqual(
            resource
              .decorate()
              .getListProperties()
              .map((p) => p.name()),
            ['id', 'title', 'platform_name', 'license'],
          );
          for (const candidate of admin.resources) {
            assert.equal(
              candidate.decorate().actions.list.action.component === 'SpliceResourceList',
              [
                'slc_item_catalog',
                'slc_tools_catalog',
                'dataset_catalog',
                'slc_bundle_catalog',
                'ValidationJob',
                'ValidationJobConstraint',
                'SearchAlias',
              ].includes(candidate.id()),
            );
          }
          for (const action of ['list', 'show', 'edit', 'new'])
            assert.equal(resource.decorate().actions[action].action.handler, AdminJS.ACTIONS[action].handler);
          for (const action of ['delete', 'bulkDelete'])
            assert.equal(resource.decorate().actions[action].isAccessible({}), false);
          for (const perPage of [undefined, 10, 25, 50, 100]) {
            const response = await api.resourceAction(
              { params: { resourceId, action: 'list' }, query: perPage ? { perPage } : {}, method: 'get' },
              {},
            );
            assert.equal(response.meta.perPage, perPage || 25);
            assert.equal(response.meta.total, 107);
            assert.equal(response.records.length, perPage || 25);
            assert.equal(queries.at(-1).take, perPage || 25);
          }
          const show = await api.recordAction(
            { params: { resourceId, recordId: '10001', action: 'show' }, method: 'get' },
            {},
          );
          assert.equal(show.record.params.license, license);
          assert.equal(show.record.params.description, 'Complete authorized description');
        },
      );
      const entry = join(directory, 'entry.js');
      await writeFile(entry, generateUserComponentEntry(admin, directory));
      componentsBundler.setInputOption('input', entry).setOutputOption('file', join(directory, 'bundle.js'));
      await componentsBundler.build();
      const app = express(),
        router = express.Router();
      app.use((req, res, next) => {
        req.oidc = {
          isAuthenticated: () => req.get('x-fixture-role') !== 'anonymous',
          user: { 'https://roles': [req.get('x-fixture-role') || 'admin'] },
        };
        next();
      });
      app.use(
        '/catalog',
        (req, res, next) => {
          catalogRequests.push({ method: req.method, path: req.path });
          // Capture render data without replacing route/controller behavior.
          res.render = (view, data) =>
            res.json({
              view,
              id: data.item?.id,
              metadata: data.metadata,
              returnTo: data.returnTo,
              catalogBackURL: data.catalogBackURL,
            });
          next();
        },
        catalogRoutes,
      );
      app.use(express.static(join(root, 'src/public')));
      router.use(formidable());
      buildAssets({ admin, router, assets: Router.assets, routes: Router.routes });
      buildRoutes({ admin, router, routes: Router.routes });
      app.use('/admin', router);
      server = await new Promise((done) => {
        const listener = app.listen(0, '127.0.0.1', () => done(listener));
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      browser = await puppeteer.launch({
        executablePath: process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        headless: true,
      });
      const page = await browser.newPage(),
        errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', (request) => (request.url().startsWith(base) ? request.continue() : request.abort()));
      const ready = async () =>
        page.waitForFunction(
          () => document.querySelector('.splice-admin-list-card')?.getAttribute('aria-busy') === 'false',
        );
      const open = async (query = '') => {
        await page.goto(base + listPath + query, { waitUntil: 'networkidle0' });
        await ready();
      };
      const clickText = async (selector, text) => {
        await page.locator(`${selector}::-p-text(${text})`).click();
      };
      await page.setViewport({ width: 1440, height: 1100 });
      await t.test('heading, live count, safe truncation and existing Show/Edit/Create routes', async () => {
        await open();
        assert.equal(await page.$eval('h1', (el) => el.textContent), 'Content Catalog');
        assert.match(
          await page.$eval('.splice-admin-list-summary', (el) => el.textContent),
          /107 records.*Showing 1–25 of 107 records/,
        );
        assert.equal(await page.$$eval('tbody [data-id]', (rows) => rows.length), 25);
        assert.equal(await page.$('input[type="checkbox"]'), null);
        assert.equal(await page.$('[data-testid="action-delete"]'), null);
        assert.deepEqual(
          await page.$$eval('thead th:not(:first-child)', (els) => els.map((el) => el.textContent.trim())),
          ['#', 'ID', 'Title', 'Platform', 'License', 'Action'],
        );
        const licenseLink = '[data-id="10001"] [data-property-name="license"] a';
        assert.equal(await page.$eval(licenseLink, (el) => el.title), license);
        assert.equal(await page.$eval(licenseLink, (el) => el.textContent.trim()), 'View license');
        assert.equal(await page.$eval(licenseLink, (el) => el.href), license);
        assert.equal(
          await page.$eval('[data-id="10002"] [data-property-name="license"]', (el) => el.textContent),
          'CC BY 4.0',
        );
        assert.equal(await page.$eval('[data-id="10001"] [data-row-number]', (el) => el.textContent), '1');
        assert.equal(
          await page.$eval('[data-id="10001"] [data-property-name="title"] a', (el) => el.getAttribute('href')),
          '/admin/resources/slc_item_catalog/records/10001/show',
        );
        const publicReads = publicQueries.length;
        await page.click('[data-id="10001"] [data-property-name="title"] a');
        await page.waitForSelector('[data-testid="property-show-description"]');
        assert.match(page.url(), /records\/10001\/show/);
        assert.equal(publicQueries.length, publicReads, 'title uses native Show rather than the public route');
        assert.match(
          await page.$eval('[data-testid="property-show-persistentID"] a', (el) => el.getAttribute('href')),
          /https:\/\/example.test\/content\/1/,
        );
        await open();
        await page.click('[data-id="10001"] summary');
        assert.deepEqual(
          await page.$$eval('[data-id="10001"] .splice-admin-row-action-links :is(a, button)', (els) =>
            els.map((el) => el.textContent.trim()),
          ),
          ['View', 'Edit', 'Delete'],
        );
        await page.locator('[data-id="10001"] .splice-admin-row-action-links [data-testid="action-show"]').click();
        await page.waitForSelector('[data-testid="property-show-description"]');
        assert.match(page.url(), /records\/10001\/show/);
        await open();
        await page.click('[data-id="10001"] summary');
        const deleteLink = '[data-id="10001"] [data-testid="catalog-record-delete"]';
        assert.equal(await page.$eval(deleteLink, (el) => el.tagName), 'BUTTON');
        const separator = await page.$eval(deleteLink, (el) => ({
          color: getComputedStyle(el).color,
          border: getComputedStyle(el).borderTopWidth,
          icon: el.querySelector('[data-icon]')?.getAttribute('data-icon'),
        }));
        assert.equal(separator.color, 'rgb(197, 44, 58)');
        assert.equal(separator.border, '1px');
        const before = structuredClone(rows),
          requestsBefore = catalogRequests.length;
        await page.click(deleteLink);
        await page.waitForSelector('dialog[open]');
        assert.match(await page.$eval('dialog', (el) => el.textContent), /Record ID: 10001/);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        assert.match(page.url(), /\/admin\/resources\/slc_item_catalog/);
        assert.deepEqual(catalogRequests.slice(requestsBefore), []);
        assert.deepEqual(rows, before, 'Cancelling confirmation never mutates a record');
        await open();
        await page.click('[data-id="10001"] summary');
        await page.locator('[data-id="10001"] .splice-admin-row-action-links [data-testid="action-edit"]').click();
        await page.waitForSelector('input[name="license"]');
        assert.equal(
          await page
            .locator('input[name="license"]')
            .map((el) => el.value)
            .wait(),
          license,
        );
        await page.locator('[data-testid="action-show"]').click();
        await page.waitForSelector('[data-testid="property-show-description"]');
        await page.waitForSelector('[data-testid="property-show-license"]', { visible: true });
        assert.match(
          await page.$eval('[data-testid="property-show-license"]', (el) => el.textContent),
          /complete-license-metadata/,
        );
        await page.locator('[data-testid="action-edit"]').click();
        await page.waitForSelector('input[name="license"]');
        assert.equal(
          await page
            .locator('input[name="license"]')
            .map((el) => el.value)
            .wait(),
          license,
        );
        await open();
        await page.click('.splice-admin-list-actions [data-testid="action-new"]');
        await page.waitForSelector('input[name="persistentID"]');
        assert.match(page.url(), /actions\/new/);
      });
      await t.test('license links accept only valid HTTP(S) URLs and preserve other literal values', async () => {
        const originalLicense = rows[1].license;
        try {
          for (const [value, linked] of [
            ['http://example.test/license', true],
            ['javascript:alert(1)', false],
            ['https://', false],
            ['CC BY 4.0', false],
          ]) {
            rows[1].license = value;
            await open();
            assert.equal(!!(await page.$('[data-id="10002"] [data-property-name="license"] a')), linked);
            assert.equal(
              await page.$eval('[data-id="10002"] [data-property-name="license"]', (el) => el.textContent.trim()),
              linked ? 'View license' : value,
            );
          }
        } finally {
          rows[1].license = originalLicense;
        }
      });
      await t.test(
        'native record permissions gate View, title, Edit, and the shared deletion confirmation',
        async () => {
          const edit = resource.decorate().actions.edit.action;
          const show = resource.decorate().actions.show.action;
          const originalEdit = edit.isAccessible,
            originalShow = show.isAccessible;
          try {
            edit.isAccessible = false;
            await open();
            await page.click('[data-id="10001"] summary');
            assert.equal(await page.$('[data-id="10001"] [data-testid="action-edit"]'), null);
            assert.ok(await page.$('[data-id="10001"] .splice-admin-row-action-links [data-testid="action-show"]'));
            assert.ok(await page.$('[data-id="10001"] [data-testid="catalog-record-delete"]'));
            show.isAccessible = false;
            await open();
            assert.equal(await page.$('[data-id="10001"] summary'), null);
            assert.equal(await page.$('[data-id="10001"] [data-property-name="title"] a'), null);
            edit.isAccessible = originalEdit;
            await open();
            await page.click('[data-id="10001"] summary');
            assert.equal(
              await page.$('[data-id="10001"] .splice-admin-row-action-links [data-testid="action-show"]'),
              null,
            );
            assert.equal(await page.$('[data-id="10001"] [data-testid="catalog-record-delete"]'), null);
            assert.ok(await page.$('[data-id="10001"] [data-testid="action-edit"]'));
          } finally {
            edit.isAccessible = originalEdit;
            show.isAccessible = originalShow;
          }
        },
      );
      await t.test('row action disclosure works by keyboard, Escape and touch/click', async () => {
        await open();
        await page.focus('[data-id="10001"] summary');
        await page.keyboard.press('Enter');
        assert.equal(await page.$eval('[data-id="10001"] details', (el) => el.open), true);
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'View');
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Edit');
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Delete');
        await page.keyboard.press('Escape');
        assert.equal(await page.$eval('[data-id="10001"] details', (el) => el.open), false);
        assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SUMMARY');
        await page.click('[data-id="10001"] summary');
        await page.click('[data-id="10001"] .splice-admin-row-action-links [data-testid="action-edit"]');
        await page.waitForSelector('input[name="license"]');
        assert.match(page.url(), /records\/10001\/edit/);
      });
      await t.test(
        'all page controls and sizes query only the requested server page; browser history works',
        async () => {
          await open();
          for (const size of ['10', '25', '50', '100']) {
            await page.select('select[aria-label="Rows per page"]', size);
            await page.waitForFunction(
              (n) => document.querySelectorAll('tbody [data-id]').length === n,
              {},
              Number(size),
            );
            await ready();
            assert.equal(queries.at(-1).take, Number(size));
            assert.equal(await page.$eval('tbody tr:last-child [data-row-number]', (el) => el.textContent), size);
          }
          await page.select('select[aria-label="Rows per page"]', '25');
          await ready();
          await clickText('.splice-admin-list-pages button', 'Next ›');
          await page.waitForFunction(() =>
            document.querySelector('.splice-admin-list-summary')?.textContent.includes('Showing 26–50'),
          );
          await ready();
          assert.equal(queries.at(-1).skip, 25);
          assert.equal(await page.$eval('tbody [data-row-number]', (el) => el.textContent), '26');
          await clickText('.splice-admin-list-pages button', 'Last »');
          await page.waitForFunction(() => document.querySelectorAll('tbody [data-id]').length === 7);
          await ready();
          assert.equal(queries.at(-1).skip, 100);
          assert.equal(await page.$eval('tbody tr:last-child [data-row-number]', (el) => el.textContent), '107');
          await page.$eval('input[aria-label="Go to page"]', (el) => {
            el.value = '';
          });
          await page.type('input[aria-label="Go to page"]', '3');
          await page.focus('input[aria-label="Go to page"]');
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => location.search.includes('page=3'));
          await ready();
          assert.equal(queries.at(-1).skip, 50);
          await clickText('.splice-admin-list-pages button', '‹ Prev');
          await page.waitForFunction(() => location.search.includes('page=2'));
          await ready();
          await page.goBack();
          await ready();
          assert.match(page.url(), /page=3/);
          await page.click('.splice-admin-list-pages [aria-label="Page 4"]');
          await page.waitForFunction(() => location.search.includes('page=4'));
          await ready();
          assert.equal(queries.at(-1).skip, 75);
          await clickText('.splice-admin-list-pages button', '« First');
          await ready();
          assert.equal(queries.at(-1).skip, 0);
        },
      );
      await t.test('native sort and filter preserve chosen page size and use backend filtering', async () => {
        await open('?perPage=50');
        await clickText('thead a', 'ID');
        await ready();
        assert.match(page.url(), /sortBy=id/);
        assert.equal(queries.at(-1).order.id, 'DESC');
        assert.equal(await page.$eval('tbody tr', (el) => el.dataset.id), '10107');
        assert.equal(await page.$eval('tbody [data-row-number]', (el) => el.textContent), '1');
        await page.click(`[data-css="${resourceId}-filter-button"]`);
        await page.waitForSelector(`[data-css="${resourceId}-filter-drawer-button-apply"]`, { visible: true });
        await page.type('input[name="filter-platform_name"]', 'OpenDSA');
        await page.locator(`[data-css="${resourceId}-filter-drawer-button-apply"]`).click();
        await page.waitForFunction(() =>
          document.querySelector('.splice-admin-list-summary')?.textContent.includes('53 records'),
        );
        await ready();
        assert.match(page.url(), /perPage=50/);
        assert.equal(queries.at(-1).take, 50);
        assert.equal(queries.at(-1).skip, 0);
        assert.equal(await page.$eval('tbody [data-row-number]', (el) => el.textContent), '1');
        assert.ok(
          await page.$$eval('tbody [data-property-name="platform_name"]', (els) =>
            els.every((el) => el.textContent === 'OpenDSA'),
          ),
        );
        await clickText('.splice-admin-list-pages button', 'Next ›');
        await page.waitForFunction(() => document.querySelectorAll('tbody [data-id]').length === 3);
        await ready();
        assert.equal(await page.$eval('tbody [data-row-number]', (el) => el.textContent), '51');
        assert.equal(await page.$eval('tbody tr:last-child [data-row-number]', (el) => el.textContent), '53');
        await page.locator(`[data-css="${resourceId}-filter-drawer-button-reset"]`).click();
        await page.waitForFunction(() =>
          document.querySelector('.splice-admin-list-summary')?.textContent.includes('107 records'),
        );
        await ready();
        assert.match(page.url(), /perPage=50/);
        await open('?filters.platform_name=Missing&perPage=25');
        assert.match(
          await page.$eval('.splice-admin-list-summary', (el) => el.textContent),
          /0 records.*Showing 0–0 of 0/,
        );
        assert.equal(await page.$$eval('tbody [data-id]', (els) => els.length), 0);
      });
      await t.test(
        'desktop and mobile layouts contain overflow, preserve keyboard links, capture screenshots',
        async () => {
          const screenshots = process.env.ADMIN_LIST_SCREENSHOT_DIR;
          if (screenshots) await mkdir(screenshots, { recursive: true });
          for (const width of [1440, 1024, 768, 390, 320]) {
            await page.setViewport({ width, height: 1100 });
            await open();
            const layout = await page.evaluate(() => {
              const app = document.querySelector('[data-css="app-content"]');
              const id = document.querySelector('[data-property-name="id"] span');
              return { overflow: app.scrollWidth > app.clientWidth, idWhiteSpace: getComputedStyle(id).whiteSpace };
            });
            assert.equal(layout.overflow, false, `no page overflow at ${width}`);
            assert.equal(layout.idWhiteSpace, 'nowrap');
            assert.equal(await page.$('thead .splice-admin-list-row-number a'), null);
            if (width === 1440) {
              const widths = await page.$$eval('thead th:not(:first-child)', (els) =>
                els.map((el) => el.getBoundingClientRect().width),
              );
              assert.equal(widths.indexOf(Math.max(...widths)), 2, 'Title has the most space');
            }
            assert.ok(
              await page.$eval('tbody tr', (el) => {
                const height = el.getBoundingClientRect().height;
                return height >= 44 && height <= 48;
              }),
              'compact rows',
            );
            await page.focus('.splice-admin-list-table');
            await page.keyboard.press('Tab');
            assert.equal(await page.evaluate(() => document.activeElement.tagName), 'A');
            if (screenshots && [1440, 390].includes(width)) {
              await page.evaluate(() => {
                document.activeElement.blur();
                document.querySelector('[data-css="app-content"]').scrollTop = 0;
              });
              const height = await page.$eval('[data-css="app-content"]', (el) => el.scrollHeight);
              await page.setViewport({ width, height: Math.max(1100, height) });
              await page.screenshot({ path: join(screenshots, `content-list-${width}.png`), fullPage: true });
              if (width === 1440) {
                await page.click('[data-id="10001"] summary');
                await page.evaluate(() => {
                  document.querySelector('[data-css="app-content"]').scrollTop = 0;
                });
                await page.screenshot({ path: join(screenshots, 'content-list-desktop-actions.png'), fullPage: true });
              }
              if (width === 390) {
                await page.$eval('.splice-admin-list-table', (el) => {
                  el.scrollLeft = el.scrollWidth;
                });
                await page.click('[data-id="10001"] summary');
                await page.screenshot({ path: join(screenshots, 'content-list-mobile-actions.png'), fullPage: true });
                await page.click('[data-id="10001"] .splice-admin-row-action-links [data-testid="action-edit"]');
                await page.waitForSelector('input[name="license"]');
                assert.match(page.url(), /records\/10001\/edit/);
              }
            }
          }
          assert.deepEqual(errors, []);
        },
      );
    } finally {
      await browser?.close();
      if (server) await new Promise((done) => server.close(done));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
