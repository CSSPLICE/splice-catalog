import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import puppeteer from 'puppeteer';

const root = resolve('.');
const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chromeWS = process.env.ADMIN_DASHBOARD_BROWSER_WS;

test(
  'SPLICE dashboard authorization, aggregates, navigation, responsive layout and keyboard controls',
  { timeout: 180000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'splice-dashboard-test-')));
    process.env.ADMIN_JS_TMP_DIR = directory;
    process.env.NODE_ENV = 'production';
    let server, browser;
    try {
      const { default: AdminJS, ApiController, Router, ViewHelpers } = await import('adminjs');
      const { default: AdminJSExpress, buildAssets, buildRoutes } = await import('@adminjs/express');
      const { componentsBundler, generateUserComponentEntry } = await import('adminjs/bundler');
      const { AppDataSource } = await import('../src/db/data-source.ts');
      const { slc_item_catalog } = await import('../src/db/entities/SLCItemCatalog.ts');
      const { slc_tools_catalog } = await import('../src/db/entities/SLCToolsCatalog.ts');
      const { dataset_catalog } = await import('../src/db/entities/DatasetCatalog.ts');
      const { slc_bundle_catalog } = await import('../src/db/entities/SLCBundleCatalog.ts');
      const { checkRole } = await import('../src/middleware/middleware.ts');
      await AppDataSource.buildMetadatas();
      AppDataSource.createQueryRunner = () => {
        throw new Error('Real database access forbidden');
      };
      let calls = [],
        failures = new Set(),
        values = { content: 12487, tools: 1263, dataset: 537, bundles: 14 };
      for (const [key, model] of Object.entries({
        content: slc_item_catalog,
        tools: slc_tools_catalog,
        dataset: dataset_catalog,
        bundles: slc_bundle_catalog,
      })) {
        model.count = async () => {
          calls.push(key);
          if (failures.has(key)) throw new Error('INTERNAL_PRIVATE_DATABASE_DETAILS');
          return values[key];
        };
      }
      let admin;
      const originalBuildRouter = AdminJSExpress.buildRouter;
      AdminJSExpress.buildRouter = (configured) => {
        admin = configured;
        return express.Router();
      };
      try {
        (await import('../src/admin-panel/adminjs-setup.ts')).setup();
      } finally {
        AdminJSExpress.buildRouter = originalBuildRouter;
      }
      const api = new ApiController({ admin });
      const oidc = (authenticated, roles = []) => ({
        isAuthenticated: () => authenticated,
        user: { 'https://roles': roles, sub: 'PRIVATE_SUBJECT', token: 'PRIVATE_TOKEN' },
      });
      const authenticated = oidc(true, ['admin']);
      const response = () => ({
        headers: {},
        statusCode: 200,
        set(k, v) {
          this.headers[k] = v;
          return this;
        },
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(data) {
          this.body = data;
          return this;
        },
      });
      await t.test('data handler rejects anonymous and non-admin OIDC sessions without count queries', async () => {
        const { dashboardHandler } = await import('../src/admin-panel/dashboard-data.ts');
        for (const [identity, status] of [
          [oidc(false), 401],
          [oidc(true), 403],
          [oidc(true, ['contributor']), 403],
        ]) {
          const res = response();
          assert.equal(await api.dashboard({ oidc: identity }, res), null);
          assert.equal(res.statusCode, status);
          assert.equal(res.headers['Cache-Control'], 'no-store');
          const fixture = response();
          assert.equal(await dashboardHandler({ oidc: identity }, fixture, true), null);
          assert.equal(fixture.statusCode, status);
        }
        assert.deepEqual(calls, []);
      });
      await t.test(
        'data handler exposes only actual counts, including legitimate zero, with independent failures',
        async () => {
          assert.deepEqual(await api.dashboard({ oidc: authenticated }, response()), { counts: values });
          assert.deepEqual(calls.sort(), ['bundles', 'content', 'dataset', 'tools']);
          values.content = 0;
          assert.equal((await api.dashboard({ oidc: authenticated }, response())).counts.content, 0);
          values.content = 12487;
          for (const failed of ['content', 'tools', 'dataset', 'bundles']) {
            failures = new Set([failed]);
            const data = await api.dashboard({ oidc: authenticated }, response());
            assert.deepEqual(data.counts, { ...values, [failed]: null });
            assert.doesNotMatch(JSON.stringify(data), /PRIVATE|INTERNAL/);
          }
          failures.clear();
        },
      );
      await t.test('stock creation routes and shell registration preserve resource identifiers', () => {
        const h = new ViewHelpers(admin);
        for (const id of ['slc_item_catalog', 'slc_tools_catalog', 'dataset_catalog']) {
          assert.equal(
            h.resourceActionUrl({ resourceId: id, actionName: 'new' }),
            `/admin/resources/${id}/actions/new`,
          );
          assert.equal(admin.findResource(id).decorate().actions.new.isAccessible({}), true);
        }
        for (const action of ['new', 'edit', 'delete', 'bulkDelete'])
          assert.equal(admin.findResource('slc_bundle_catalog').decorate().actions[action].isAccessible({}), false);
        assert.equal(admin.options.branding.withMadeWithLove, false);
        const expectedComponents = {
          ActionButton: 'NativeActionButton',
          RecordInList: 'ResourceListRecord',
          RecordsTableHeader: 'ResourceListTableHeader',
          SelectedRecords: 'NativeSelectedRecords',
          SidebarBranding: 'SidebarBranding',
          SidebarFooter: 'SidebarFooter',
          SidebarResourceSection: 'SidebarResourceSection',
          SpliceAliasForm: 'SearchAliasForm',
          SpliceAliasShow: 'SearchAliasShow',
          SpliceBundleForm: 'BundleForm',
          SpliceBundleShow: 'BundleShow',
          SpliceContentForm: 'ContentForm',
          SpliceContentShow: 'ContentShow',
          SpliceDashboard: 'Dashboard',
          SpliceListValue: 'ResourceListValue',
          SpliceResourceList: 'ResourceList',
          SpliceValidationShow: 'ValidationShow',
          TopBar: 'TopBar',
        };
        assert.deepEqual(
          admin.componentLoader.getComponents(),
          Object.fromEntries(
            Object.entries(expectedComponents).map(([id, file]) => [
              id,
              join(root, 'src/admin-panel/components', file),
            ]),
          ),
        );
      });
      const entry = join(directory, 'entry.js'),
        bundle = join(directory, 'bundle.js');
      await writeFile(entry, generateUserComponentEntry(admin, directory));
      componentsBundler.setInputOption('input', entry).setOutputOption('file', bundle);
      await componentsBundler.build();
      assert.match(await readFile(bundle, 'utf8'), /SPLICE Administration/);
      const app = express(),
        router = express.Router();
      app.use(express.static(join(root, 'src/public')));
      app.use((req, res, next) => {
        const mode = req.headers['x-test-identity'];
        req.oidc =
          mode === 'anonymous' ? oidc(false) : mode === 'contributor' ? oidc(true, ['contributor']) : authenticated;
        next();
      });
      buildAssets({ admin, router, assets: Router.assets, routes: Router.routes });
      buildRoutes({ admin, router, routes: Router.routes });
      app.use('/admin', checkRole('admin'), router);
      const accountRequests = [];
      app.get(['/', '/catalog/', '/toolcatalog/', '/datasetcatalog/', '/profile', '/logout'], (req, res) => {
        if (['/profile', '/logout'].includes(req.path)) accountRequests.push([req.method, req.path]);
        res.send(`Fixture destination ${req.path}`);
      });
      app.use((err, req, res, next) => res.status(500).json({ error: 'Fixture request failed' }));
      server = await new Promise((done) => {
        const listener = app.listen(0, '127.0.0.1', () => done(listener));
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      await t.test('mounted dashboard and API enforce existing role middleware', async () => {
        for (const path of ['/admin', '/admin/api/dashboard']) {
          for (const [mode, status] of [
            ['anonymous', 401],
            ['contributor', 403],
          ])
            assert.equal((await fetch(base + path, { headers: { 'x-test-identity': mode } })).status, status);
        }
        const res = await fetch(base + '/admin/api/dashboard');
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await res.json(), { counts: values });
        const { dashboardHandler } = await import('../src/admin-panel/dashboard-data.ts');
        assert.deepEqual(await dashboardHandler({ oidc: authenticated }, response(), true), { counts: values, bundleWrites: true });
      });
      browser = chromeWS
        ? await puppeteer.connect({ browserWSEndpoint: chromeWS })
        : await puppeteer.launch({ executablePath: chrome, headless: true });
      const page = await browser.newPage(),
        errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setRequestInterception(true);
      const forward = async (req) => {
        if (new URL(req.url()).origin !== base) return req.abort();
        if (!chromeWS) return req.continue();
        const result = await fetch(req.url(), { headers: req.headers(), redirect: 'manual' });
        const headers = Object.fromEntries(result.headers);
        delete headers['content-encoding'];
        delete headers['content-length'];
        return req.respond({ status: result.status, headers, body: Buffer.from(await result.arrayBuffer()) });
      };
      page.on('request', forward);
      const open = async () => {
        await page.goto(base + '/admin', { waitUntil: 'networkidle0' });
        await page.waitForSelector('.splice-admin-catalog-card');
        await page.waitForFunction(
          () => !document.querySelector('.splice-admin-count').textContent.includes('Loading'),
        );
      };
      await t.test('dashboard links point to the correct native and public destinations', async () => {
        await page.setViewport({ width: 1440, height: 1100 });
        await open();
        assert.deepEqual(
          await page.$$eval('.splice-admin-card-actions a', (links) => links.map((a) => a.getAttribute('href'))),
          [
            '/catalog/',
            '/admin/resources/slc_item_catalog/actions/new',
            '/toolcatalog/',
            '/admin/resources/slc_tools_catalog/actions/new',
            '/datasetcatalog/',
            '/admin/resources/dataset_catalog/actions/new',
            '/admin/resources/slc_bundle_catalog',
          ],
        );
        assert.deepEqual(await page.$$eval('.splice-admin-tool', (links) => links.map((a) => a.getAttribute('href'))), [
          '/admin/resources/OntologyClasses',
          '/admin/resources/ValidationJob',
          '/admin/usage-statistics',
          '/admin/resources/ItemClassification',
        ]);
        assert.match(await page.$eval('.splice-admin-catalog-card:last-child .splice-admin-card-meta', (el) => el.textContent),
          /Browse \/ Edit \/ Delete \(unavailable\)/);
        assert.equal(await page.$('.splice-admin-catalog-card:last-child [aria-label^="Create new"]'), null);
        const sidebarLinks = await page.$$eval('.splice-admin-navigation a', (links) =>
          links.map((a) => [a.textContent.trim(), a.getAttribute('href')]),
        );
        assert.equal(sidebarLinks.length, 14);
        assert.ok(
          sidebarLinks.some(
            ([name, href]) => name === 'Content Catalog' && href === '/admin/resources/slc_item_catalog',
          ),
        );
        assert.equal(await page.$eval('.splice-admin-brand', (a) => a.textContent.trim()), '△SPLICE');
        assert.equal(await page.$eval('.splice-admin-brand', (a) => a.getAttribute('href')), '/');
        assert.equal(await page.$eval('.splice-admin-brand', (a) => a.target), '');
        const tabs = (await browser.pages()).length;
        await Promise.all([
          page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
          page.click('.splice-admin-brand-mark'),
        ]);
        assert.equal(page.url(), `${base}/`);
        assert.equal((await browser.pages()).length, tabs);
        await open();
        assert.equal(await page.$eval('.splice-admin-navigation > a', (a) => a.getAttribute('href')), '/admin');
        await page.click('.splice-admin-navigation > a');
        assert.equal(page.url(), `${base}/admin`);
        await page.waitForSelector('.splice-admin-catalog-card');
        assert.equal(await page.$$eval('[data-css="topbar"], .splice-admin-topbar', (els) => els.length), 0);
        const placement = await page.evaluate(() => {
          const main = document.querySelector('.splice-admin-dashboard');
          const hero = document.querySelector('.splice-admin-hero');
          const brand = document.querySelector('.splice-admin-brand-mark');
          return {
            mainTop: main.getBoundingClientRect().top,
            heroTop: hero.getBoundingClientRect().top,
            heroHeight: hero.getBoundingClientRect().height,
            brandTop: brand.getBoundingClientRect().top,
            titleSize: parseFloat(getComputedStyle(document.querySelector('.splice-admin-hero h1')).fontSize),
          };
        });
        assert.equal(placement.mainTop, 0, 'desktop content starts at the viewport top');
        assert.equal(placement.heroTop, 28, 'only the dashboard inset remains above the hero');
        assert.ok(Math.abs(placement.heroTop - placement.brandTop) <= 4, 'hero aligns with the logo');
        assert.ok(placement.titleSize > 40, 'desktop title uses the larger reference proportions');
        assert.ok(placement.heroHeight < 176, 'desktop hero leaves room for catalog cards');
        assert.doesNotMatch(
          await page.$eval('.splice-admin-dashboard', (el) => el.textContent),
          /Recent Activity|System Status|User Management|activity log/,
        );
        for (const label of ['Content Catalog', 'Tools Catalog', 'Dataset Catalog']) {
          await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
            page.click(`[aria-label="Manage ${label}"]`),
          ]);
          assert.ok((await page.$eval('body', (el) => el.textContent)).startsWith('Fixture destination'));
          await open();
        }
      });
      await t.test('counts render Unavailable independently and on a total API failure', async () => {
        failures.add('tools');
        await open();
        assert.deepEqual(await page.$$eval('.splice-admin-count', (els) => els.map((el) => el.textContent.trim())), [
          '12,487 records',
          'Unavailable',
          '537 records',
          '14 records',
        ]);
        failures.clear();
        const failApi = (req) => req.url().endsWith('/api/dashboard') ? req.abort() : forward(req);
        page.removeAllListeners('request');
        page.on('request', failApi);
        await open();
        assert.deepEqual(await page.$$eval('.splice-admin-count', (els) => els.map((el) => el.textContent.trim())), [
          'Unavailable',
          'Unavailable',
          'Unavailable',
          'Unavailable',
        ]);
        page.removeAllListeners('request');
        page.on('request', forward);
      });
      await t.test('responsive columns, native mobile sidebar and screenshots at five widths', async () => {
        if (process.env.ADMIN_DASHBOARD_SCREENSHOT_DIR)
          await mkdir(process.env.ADMIN_DASHBOARD_SCREENSHOT_DIR, { recursive: true });
        for (const [width, columns, tools] of [
          [1440, 2, 2],
          [1024, 2, 2],
          [768, 2, 2],
          [390, 1, 1],
          [320, 1, 1],
        ]) {
          await page.setViewport({ width, height: 1100 });
          await open();
          const layout = await page.evaluate(() => ({
            cards: getComputedStyle(document.querySelector('.splice-admin-catalog-grid')).gridTemplateColumns.split(' ')
              .length,
            tools: getComputedStyle(document.querySelector('.splice-admin-tools-grid')).gridTemplateColumns.split(' ')
              .length,
            overflow:
              document.querySelector('[data-css="app-content"]').scrollWidth >
              document.querySelector('[data-css="app-content"]').clientWidth,
            image: getComputedStyle(document.querySelector('.splice-admin-hero')).backgroundImage,
            cardBoxes: [...document.querySelectorAll('.splice-admin-catalog-card')].map((card) => {
              const { top, width, height } = card.getBoundingClientRect();
              const buttons = card.querySelector('.splice-admin-card-actions').getBoundingClientRect();
              return { top, width, height, actionsOffset: buttons.top - top };
            }),
            toolsGap: document.querySelector('.splice-admin-quick-tools').getBoundingClientRect().top -
              document.querySelector('.splice-admin-catalog-grid').getBoundingClientRect().bottom,
          }));
          if (width >= 1324)
            assert.equal(await page.$eval('[data-css="sidebar"]', (el) => el.getBoundingClientRect().width), 256);
          assert.equal(layout.cards, columns, `catalog columns at ${width}`);
          assert.equal(layout.tools, tools, `tool columns at ${width}`);
          assert.equal(layout.overflow, false, `no horizontal overflow at ${width}`);
          assert.match(layout.image, /splice1.jpg/);
          assert.ok(layout.toolsGap > 0 && layout.toolsGap <= 20);
          if (columns === 2) {
            assert.equal(new Set(layout.cardBoxes.map(({ top }) => top)).size, 2);
            for (const box of layout.cardBoxes) {
              assert.ok(Math.abs(box.width - layout.cardBoxes[0].width) < 1);
              assert.ok(Math.abs(box.height - layout.cardBoxes[0].height) < 1);
              assert.ok(Math.abs(box.actionsOffset - layout.cardBoxes[0].actionsOffset) < 1,
                `aligned actions at ${width}: ${JSON.stringify(layout.cardBoxes)}`);
            }
          }
          if (process.env.ADMIN_DASHBOARD_SCREENSHOT_DIR) {
            // AdminJS scrolls the content pane, so expand the viewport to capture the complete dashboard.
            const height = await page.$eval('[data-css="app-content"]', (el) => el.scrollHeight);
            await page.setViewport({ width, height: Math.max(height, 1100) });
            await page.screenshot({
              path: join(process.env.ADMIN_DASHBOARD_SCREENSHOT_DIR, `dashboard-${width}.png`),
              fullPage: true,
            });
          }
          if (width < 1324) {
            await page.click('.splice-admin-menu-button');
            await page.waitForFunction(
              () =>
                document.querySelector('[data-css="sidebar"]').classList.contains('visible') &&
                document.querySelector('[data-css="sidebar"]').getBoundingClientRect().left >= 0,
            );
            assert.equal(
              await page.$eval('.splice-admin-menu-button', (el) => el.getAttribute('aria-expanded')),
              'true',
            );
            await page.focus('.splice-admin-navigation a');
            await page.keyboard.press('Enter');
            await page.waitForFunction(
              () =>
                document.querySelector('[data-css="sidebar"]').classList.contains('hidden') &&
                document.querySelector('[data-css="sidebar"]').getBoundingClientRect().right <= 0,
            );
          }
        }
      });
      await t.test('skip link, focus ring, account menu and mobile navigation work from the keyboard', async () => {
        await page.setViewport({ width: 390, height: 480 });
        await open();
        await page.focus('.splice-admin-skip');
        await page.keyboard.press('Enter');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'splice-admin-main');
        await page.focus('.splice-admin-menu-button');
        await page.keyboard.press('Enter');
        await page.waitForFunction(
          () =>
            document.querySelector('[data-css="sidebar"]').classList.contains('visible') &&
            document.querySelector('[data-css="sidebar"]').getBoundingClientRect().left >= 0,
        );
        await page.focus('.splice-admin-navigation a');
        assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), 'solid');
        await page.keyboard.press('Enter');
        await page.waitForFunction(
          () =>
            document.querySelector('[data-css="sidebar"]').classList.contains('hidden') &&
            document.querySelector('[data-css="sidebar"]').getBoundingClientRect().right <= 0,
        );
        await page.click('.splice-admin-menu-button');
        await page.waitForFunction(
          () =>
            document.querySelector('[data-css="sidebar"]').classList.contains('visible') &&
            document.querySelector('[data-css="sidebar"]').getBoundingClientRect().left >= 0,
        );
        const footerPosition = await page.evaluate(() => {
          const resources = document.querySelector('[data-css="sidebar-resources"]');
          resources.scrollTop = resources.scrollHeight;
          const footer = document.querySelector('[data-css="sidebar-footer"]');
          const rect = footer.getBoundingClientRect();
          return {
            top: rect.top,
            bottom: rect.bottom,
            scrolls: resources.scrollHeight > resources.clientHeight,
            accountInSidebar: Boolean(document.querySelector('[data-css="sidebar"] .splice-admin-account')),
          };
        });
        assert.equal(footerPosition.scrolls, true, 'resource navigation scrolls on a short viewport');
        assert.equal(footerPosition.accountInSidebar, true);
        assert.ok(
          footerPosition.top >= 0 && footerPosition.bottom <= 480,
          'account stays visible below scrolling resources',
        );
        await page.focus('.splice-admin-account summary');
        await page.keyboard.press('Enter');
        assert.equal(await page.$eval('.splice-admin-account', (el) => el.open), true);
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement.getAttribute('href')), '/profile');
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement.getAttribute('href')), '/logout');
        await page.keyboard.press('Escape');
        assert.equal(await page.$eval('.splice-admin-account', (el) => el.open), false);
        assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), 'solid');
        for (const destination of ['/profile', '/logout']) {
          await page.focus('.splice-admin-account summary');
          await page.keyboard.press('Enter');
          // Wait for AdminJS's native slide-in before exercising pointer navigation.
          await page.waitForFunction(
            () => document.querySelector('[data-css="sidebar"]').getBoundingClientRect().left >= 0,
          );
          const menu = await page.$eval('.splice-admin-account nav', (el) => {
            const rect = el.getBoundingClientRect();
            return { top: rect.top, bottom: rect.bottom, height: rect.height };
          });
          assert.ok(menu.top >= 0 && menu.bottom <= 480 && menu.height > 0, 'upward account menu stays in view');
          if (destination === '/profile' && process.env.ADMIN_DASHBOARD_SCREENSHOT_DIR)
            await page.screenshot({
              path: join(process.env.ADMIN_DASHBOARD_SCREENSHOT_DIR, 'sidebar-account-390.png'),
            });
          await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
            page.click(`.splice-admin-account a[href="${destination}"]`),
          ]);
          assert.equal(page.url(), base + destination);
          assert.equal(await page.$eval('body', (el) => el.textContent), `Fixture destination ${destination}`);
          await open();
          await page.click('.splice-admin-menu-button');
          await page.waitForFunction(
            () =>
              document.querySelector('[data-css="sidebar"]').classList.contains('visible') &&
              document.querySelector('[data-css="sidebar"]').getBoundingClientRect().left >= 0,
          );
        }
        assert.deepEqual(accountRequests, [
          ['GET', '/profile'],
          ['GET', '/logout'],
        ]);
        await page.focus('.splice-admin-brand');
        await page.keyboard.press('Tab');
        await page.keyboard.down('Shift');
        await page.keyboard.press('Tab');
        await page.keyboard.up('Shift');
        assert.equal(await page.$eval('.splice-admin-brand', (el) => el === document.activeElement), true);
        assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), 'solid');
        await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.keyboard.press('Enter')]);
        assert.equal(page.url(), `${base}/`);
      });
      assert.deepEqual(errors, []);
      assert.equal(AppDataSource.isInitialized, false);
    } finally {
      await browser?.close();
      if (server) await new Promise((done) => server.close(done));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
