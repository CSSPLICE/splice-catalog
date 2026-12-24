import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import express from 'express';
import formidable from 'express-formidable';
import puppeteer from 'puppeteer';

const root = resolve('.');
const executablePath = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const resourceId = 'slc_item_catalog';
const listPath = `/admin/resources/${resourceId}`;
const catalogIds = [resourceId, 'slc_tools_catalog', 'dataset_catalog'];
const buttonSelector = '[data-testid="slc-delete-selected"]';
const slotSelector = '[data-testid="slc-delete-selected-slot"]';
const fixturePid = (id) => `https://example.test/exercise/${id}/a%2Fb?x=1&y=2#section`;

test(
  'native catalog deletion is disabled in the real AdminJS UI and API while other resources and builds are preserved',
  { timeout: 180000 },
  async (t) => {
    assert.ok(existsSync(executablePath), 'Set CHROME_BIN to a local Chrome executable');
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'splice-admin-selection-')));
    // Keep all generated bundles outside the checkout, including its pre-existing .adminjs directory.
    process.env.ADMIN_JS_TMP_DIR = directory;
    process.env.NODE_ENV = 'production';
    let server, browser;
    try {
      const { default: AdminJS, ActionDecorator, ApiController, Router } = await import('adminjs');
      const { default: AdminJSExpress, buildAssets, buildRoutes } = await import('@adminjs/express');
      const { componentsBundler, generateUserComponentEntry } = await import('adminjs/bundler');
      const { AppDataSource } = await import('../src/db/data-source.ts');
      const { slc_item_catalog } = await import('../src/db/entities/SLCItemCatalog.ts');
      const { slc_tools_catalog } = await import('../src/db/entities/SLCToolsCatalog.ts');
      const { dataset_catalog } = await import('../src/db/entities/DatasetCatalog.ts');
      const { ItemClassification } = await import('../src/db/entities/ItemClassification.ts');
      const { SearchAlias } = await import('../src/db/entities/SearchAlias.ts');
      const { meilisearchService } = await import('../src/services/MeilisearchService.ts');
      const indexWrites = [];
      for (const method of ['indexCatalogItems', 'deleteItem', 'deleteDocument', 'deleteDocuments', 'deleteIndex']) {
        meilisearchService[method] = async (...args) => {
          indexWrites.push({ method, args });
        };
      }

      await AppDataSource.buildMetadatas();
      AppDataSource.createQueryRunner = () => {
        throw new Error('Real database access is forbidden in these tests');
      };
      const otherRemovals = [];
      const removed = [],
        bulkPosts = [],
        bulkGets = [],
        storage = new Map();
      function matches(row, where = {}) {
        return Object.entries(where).every(([key, value]) => {
          if (value?.type === 'in') return value.value.some((entry) => String(entry) === String(row[key]));
          if (value?.type === 'like') return String(row[key]).includes(value.value.slice(1, -1));
          return String(row[key]) === String(value);
        });
      }
      function instance(model, row, relations) {
        if (!row) return null;
        const result = Object.assign(new model(), row);
        if (model === ItemClassification) {
          delete result.item;
          if (relations?.item)
            result.item = [...storage.get(slc_item_catalog).values()].find(
              (item) => item.persistentID === row.item.persistentID,
            );
        }
        return result;
      }
      for (const model of [slc_item_catalog, slc_tools_catalog, dataset_catalog, ItemClassification, SearchAlias]) {
        storage.set(model, new Map());
        model.findOneBy = async (where) =>
          instance(
            model,
            [...storage.get(model).values()].find((row) => matches(row, where)),
          );
        model.findBy = async (where) =>
          [...storage.get(model).values()].filter((row) => matches(row, where)).map((row) => instance(model, row));
        model.find = async (options = {}) => {
          const rows = [...storage.get(model).values()].filter((row) => matches(row, options.where));
          const [field, direction] = Object.entries(options.order || { id: 'ASC' })[0];
          rows.sort(
            (a, b) =>
              String(a[field]).localeCompare(String(b[field]), undefined, { numeric: true }) *
              (direction === 'DESC' ? -1 : 1),
          );
          return rows
            .slice(options.skip || 0, (options.skip || 0) + (options.take ?? rows.length))
            .map((row) => instance(model, row, options.relations));
        };
        model.count = async (options) =>
          [...storage.get(model).values()].filter((row) => matches(row, options.where)).length;
      }
      slc_item_catalog.prototype.remove = async function () {
        assert.equal(storage.get(slc_item_catalog).get(this.id)?.persistentID, this.persistentID);
        removed.push(this.id);
        storage.get(slc_item_catalog).delete(this.id);
        return this;
      };
      for (const model of [slc_tools_catalog, dataset_catalog, SearchAlias]) {
        model.prototype.remove = async function () {
          otherRemovals.push({ resourceId: new model().constructor.name, id: this.id });
          storage.get(model).delete(this.id);
          return this;
        };
      }
      function reset() {
        otherRemovals.length = 0;
        indexWrites.length = 0;
        removed.length = 0;
        bulkPosts.length = 0;
        bulkGets.length = 0;
        storage.get(slc_item_catalog).clear();
        for (let id = 1; id <= 105; id++)
          storage.get(slc_item_catalog).set(id, {
            id,
            persistentID: fixturePid(id),
            title: `Exercise ${String(id).padStart(3, '0')}`,
            catalog_type: 'SLCItemCatalog',
            platform_name: id <= 100 ? 'Alpha' : 'Beta',
            iframe_url: 'https://example.test/resource',
            description: 'Synthetic exercise',
            license: 'Test',
            author: [],
            institution: [],
            keywords: [],
            features: [],
            programming_language: [],
            natural_language: [],
            protocol: [],
            protocol_url: [],
          });
        for (const model of [slc_tools_catalog, dataset_catalog]) {
          storage.get(model).clear();
          for (let id = 1; id <= 105; id++)
            storage.get(model).set(id, {
              id,
              platform_name: `Tool ${id}`,
              platform: id <= 100 ? 'Alpha' : 'Beta',
              title: `Dataset ${id}`,
              dataset_name: `Dataset ${id}`,
              catalog_type: 'SLCToolsCatalog',
              url: 'https://example.test/tool',
              lti_credentials: 'SYNTHETIC_ADMIN_ONLY_METADATA',
            });
        }
        storage.get(SearchAlias).clear();
        storage.get(SearchAlias).set(1, { id: 1, term: 'tree', synonym: 'trees', is_active: 1 });
        storage.get(ItemClassification).set(1, { id: 1, item: { persistentID: fixturePid(42) } });
      }
      reset();

      // Capture the actual application configuration without starting a watcher or writing cached assets.
      let admin,
        watches = 0;
      const originalBuildRouter = AdminJSExpress.buildRouter;
      const originalWatch = AdminJS.prototype.watch;
      AdminJSExpress.buildRouter = (configured) => {
        admin = configured;
        return express.Router();
      };
      AdminJS.prototype.watch = async () => {
        watches++;
      };
      const { setup } = await import('../src/admin-panel/adminjs-setup.ts');
      try {
        process.env.NODE_ENV = 'development';
        setup();
        assert.equal(watches, 1, 'development must rebuild custom components');
        process.env.NODE_ENV = 'production';
        setup();
        assert.equal(watches, 1, 'production uses the existing Express initialization');
      } finally {
        AdminJSExpress.buildRouter = originalBuildRouter;
        AdminJS.prototype.watch = originalWatch;
      }

      assert.deepEqual(
        Object.keys(admin.componentLoader.getComponents()).sort(),
        [
          'ActionButton',
          'SelectedRecords',
          'RecordInList',
          'RecordsTableHeader',
          'SidebarBranding',
          'SidebarFooter',
          'SidebarResourceSection',
          'SpliceAliasForm',
          'SpliceAliasShow',
          'SpliceBundleForm',
          'SpliceBundleShow',
          'SpliceContentForm',
          'SpliceContentShow',
          'SpliceDashboard',
          'SpliceListValue',
          'SpliceResourceList',
          'SpliceValidationShow',
          'TopBar',
        ].sort(),
        'dashboard, shell and shared list components are registered; legacy deletion overrides stay unregistered',
      );

      const api = new ApiController({ admin }, { email: 'synthetic-admin@example.test' });
      await t.test(
        'unsafe global action stays absent, pagination and resource actions/adapters are preserved',
        async () => {
          for (const id of catalogIds) {
            const resource = admin.findResource(id);
            assert.equal(resource.decorate().actions.deleteAll, undefined);
            for (const name of ['delete', 'bulkDelete', 'list', 'show', 'edit', 'new']) {
              const action = resource.decorate().actions[name];
              assert.equal(action.action.handler, AdminJS.ACTIONS[name].handler);
              const enabled = !['delete', 'bulkDelete'].includes(name);
              assert.equal(action.isAccessible({}), enabled);
              assert.equal(action.isVisible({}), enabled);
            }
            for (const method of ['get', 'post']) {
              await assert.rejects(
                api.resourceAction({ params: { resourceId: id, action: 'deleteAll' }, query: {}, method }, {}),
              );
            }
            const listed = await api.resourceAction(
              { params: { resourceId: id, action: 'list' }, query: {}, method: 'get' },
              {},
            );
            assert.equal(listed.meta.perPage, 25);
          }
          assert.equal(admin.findResource(resourceId).idName(), 'id');
          assert.deepEqual(
            AppDataSource.getMetadata(slc_item_catalog).primaryColumns.map((column) => column.propertyName),
            ['persistentID'],
          );
          const classification = await api.recordAction(
            { params: { resourceId: 'ItemClassification', recordId: '1', action: 'show' }, method: 'get' },
            {},
          );
          assert.equal(classification.record.params['item.persistentID'], '42');
          assert.equal(classification.record.populated['item.persistentID'].params.persistentID, fixturePid(42));
          assert.deepEqual(removed, []);
          assert.equal(AppDataSource.isInitialized, false);
          for (const id of [
            'OntologyClasses',
            'OntologyRelations',
            'OntologyAliases',
            'ItemClassification',
            'SearchAlias',
            'ValidationJob',
            'ValidationJobConstraint',
          ]) {
            const actions = admin.findResource(id).decorate().actions;
            for (const name of ['delete', 'bulkDelete']) {
              assert.equal(actions[name].action.handler, AdminJS.ACTIONS[name].handler);
              assert.equal(actions[name].isAccessible({}), true);
              assert.equal(actions[name].isVisible({}), true);
            }
            if (id === 'ValidationJob' || id === 'ValidationJobConstraint') {
              assert.equal(actions.new.isAccessible({}), false);
              assert.equal(actions.edit.isAccessible({}), false);
            }
          }
        },
      );

      await t.test(
        'the Gulp task retains legacy JSX and packages the dashboard while its bundle excludes deletion overrides',
        async () => {
          const { adminComponents } = await import('../gulpfile.mjs');
          const project = join(directory, 'packaging');
          const source = join(project, 'src/admin-panel/components');
          const destination = join(project, 'dist/admin-panel/components');
          await mkdir(source, { recursive: true });
          await cp(join(root, 'src/admin-panel/components'), source, { recursive: true });
          try {
            process.chdir(project);
            const stream = adminComponents();
            stream.resume();
            await finished(stream);
          } finally {
            process.chdir(root);
          }
          const names = await readdir(source);
          for (const name of [
            'SelectionPlacement.jsx',
            'SLCListDeleteSlot.jsx',
            'SLCSelectedDeleteTable.jsx',
            'SLCSelectedDeleteToolbar.jsx',
          ])
            assert.ok(names.includes(name));
          for (const name of names)
            assert.equal(await readFile(join(source, name), 'utf8'), await readFile(join(destination, name), 'utf8'));
          const { ComponentLoader } = await import('adminjs');
          const copiedLoader = new ComponentLoader();
          for (const [name, path] of Object.entries(admin.componentLoader.getComponents())) {
            copiedLoader[name.startsWith('Splice') ? 'add' : 'override'](
              name,
              join(destination, `${path.split('/').at(-1)}.jsx`),
            );
          }
          const bundleDirectory = join(project, '.adminjs');
          await mkdir(bundleDirectory);
          const entry = join(bundleDirectory, 'production-entry.js');
          await writeFile(
            entry,
            generateUserComponentEntry({ options: {}, componentLoader: copiedLoader }, bundleDirectory),
          );
          // Copied files live in a temporary project; resolve their external imports through AdminJS globals.
          componentsBundler
            .setInputOption('input', entry)
            .setOutputOption('file', join(directory, 'production-bundle.js'));
          await componentsBundler.build();
          assert.match(await readFile(join(directory, 'production-bundle.js'), 'utf8'), /SPLICE Administration/);
          assert.doesNotMatch(
            await readFile(join(directory, 'production-bundle.js'), 'utf8'),
            /Delete selected|SelectionPlacement|SLCListDeleteSlot|SLCSelectedDeleteTable|SLCSelectedDeleteToolbar/,
          );
        },
      );

      // Exercise the source component bundle too, using exactly the application's component registration.
      const entry = join(directory, 'entry.js');
      await writeFile(entry, generateUserComponentEntry(admin, directory));
      const bundlePath = join(directory, 'bundle.js');
      componentsBundler.setInputOption('input', entry).setOutputOption('file', bundlePath);
      await componentsBundler.build();
      assert.doesNotMatch(
        await readFile(bundlePath, 'utf8'),
        /Delete selected|SelectionPlacement|SLCListDeleteSlot|SLCSelectedDeleteTable|SLCSelectedDeleteToolbar/,
      );
      const app = express();
      app.use(express.static(join(root, 'src/public')));
      const router = express.Router();
      router.use((req, res, next) => {
        req.session = { adminUser: { email: 'synthetic-admin@example.test' } };
        if (req.path.includes('/bulk/bulkDelete')) {
          (req.method === 'POST' ? bulkPosts : bulkGets).push(String(req.query.recordIds).split(',').map(Number));
        }
        next();
      });
      router.use(formidable());
      buildAssets({ admin, router, assets: Router.assets, routes: Router.routes });
      buildRoutes({ admin, router, routes: Router.routes });
      app.use('/admin', router);
      app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
      server = await new Promise((done) => {
        const listener = app.listen(0, '127.0.0.1', () => done(listener));
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      browser = await puppeteer.launch({ executablePath, headless: true });
      const page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 1000 });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', (request) => (request.url().startsWith(base) ? request.continue() : request.abort()));
      async function open(path = listPath) {
        await page.goto(`${base}${path}`, { waitUntil: 'networkidle0' });
        if (path.startsWith(listPath) && !/\/records\//.test(path))
          await page.waitForSelector('[data-css="slc_item_catalog-list-table-wrapper"]');
      }
      async function noNativeDeletionControls() {
        for (const selector of [
          buttonSelector,
          slotSelector,
          '[data-testid="action-delete"]',
          '[data-testid="action-bulkDelete"]',
          '[data-testid="action-deleteAll"]',
        ]) {
          assert.equal(await page.$$eval(selector, (nodes) => nodes.length), 0, selector);
        }
        assert.doesNotMatch(await page.$eval('body', (node) => node.textContent), /Delete selected/);
      }
      async function select(id) {
        await page.click(`[data-id="${id}"] input[type="checkbox"]`);
      }
      for (const id of catalogIds) {
        await t.test(
          `${id}: list, Show, Edit, Create new and Filter work without orphaned deletion controls`,
          async () => {
            reset();
            const path = `/admin/resources/${id}`;
            const field = id === 'slc_tools_catalog' ? 'platform_name' : 'title';
            await open(path);
            await page.waitForSelector(`[data-css="${id}-list-table-wrapper"]`);
            assert.equal(await page.$('[data-css="topbar"]'), null);
            const listTop = await page.$eval(
              `[data-css="${id}-list-breadcrumbs"]`,
              (el) => el.getBoundingClientRect().top,
            );
            assert.ok(listTop >= 0 && listTop <= 48, 'list starts at its normal inset without a header gap');
            await noNativeDeletionControls();
            assert.equal(await page.$$eval('tbody [data-id]', (nodes) => nodes.length), 25);
            assert.equal(await page.$$eval('input[type="checkbox"]', (nodes) => nodes.length), 0);
            assert.equal(await page.$$eval('caption', (nodes) => nodes.length), 0);
            await page.click('[data-id="1"] [data-testid="actions-dropdown"]');
            if (id === resourceId) {
              await page.click('[data-id="1"] .splice-admin-row-action-links [data-testid="action-edit"]');
              await page.waitForSelector(`input[name="${field}"]`);
              await page.click('[data-testid="action-show"]');
            } else {
              await page.waitForSelector('[data-id="1"] [data-testid="action-show"]', { visible: true });
              await page.click('[data-id="1"] [data-testid="action-show"]');
            }
            await page.waitForFunction(() => location.pathname.endsWith('/records/1/show'));
            await page.waitForSelector(`[data-testid="property-show-${field}"]`);
            await noNativeDeletionControls();
            await page.click('[data-testid="action-edit"]');
            await page.waitForSelector(`input[name="${field}"]`);
            assert.equal(await page.$('[data-css="topbar"]'), null);
            if (id === 'slc_tools_catalog') {
              assert.equal(
                await page.$eval('input[name="lti_credentials"]', (node) => node.value),
                'SYNTHETIC_ADMIN_ONLY_METADATA',
              );
            }
            await noNativeDeletionControls();
            await open(path);
            await page.click('[data-testid="action-new"]');
            await page.waitForFunction(() => location.pathname.endsWith('/actions/new'));
            await page.waitForSelector(`input[name="${field}"]`);
            const formTop = await page.$eval(
              `[data-css="${id}-new-breadcrumbs"]`,
              (el) => el.getBoundingClientRect().top,
            );
            assert.ok(formTop >= 0 && formTop <= 48, 'creation form starts at its normal inset without a header gap');
            await noNativeDeletionControls();
            await open(path);
            await page.click(`[data-css="${id}-filter-button"]`);
            await page.waitForSelector(`[data-css="${id}-filter-drawer-button-apply"]`, { visible: true });
            await page.type(`[data-css="${id}-filter-drawer"] input[name="filter-${field}"]`, 'Missing');
            await page.locator(`[data-css="${id}-filter-drawer-button-apply"]`).click();
            await page.waitForFunction(() => location.search.includes('Missing'));
            await page.waitForFunction(() => document.querySelectorAll('tbody [data-id]').length === 0);
            await noNativeDeletionControls();
            await open(path + '?page=2&perPage=100');
            await page.waitForFunction(() => document.querySelectorAll('tbody [data-id]').length === 5);
            await noNativeDeletionControls();
            await page.setViewport({ width: 375, height: 900 });
            try {
              await open(path);
              await noNativeDeletionControls();
              assert.equal(await page.$$eval('input[type="checkbox"]', (nodes) => nodes.length), 0);
            } finally {
              await page.setViewport({ width: 1440, height: 1000 });
            }
            assert.deepEqual(removed, []);
            assert.deepEqual(otherRemovals, []);
            assert.deepEqual(indexWrites, []);
            assert.deepEqual(bulkPosts, []);
          },
        );
      }

      // A synthetic extra action verifies that removing the old button preserves other toolbar controls.
      const itemResource = admin.findResource(resourceId);
      itemResource.decorate().actions.keepSelection = new ActionDecorator({
        action: {
          name: 'keepSelection',
          label: 'Keep selection action',
          actionType: 'bulk',
          component: false,
          handler: async () => ({ records: [] }),
        },
        admin,
        resource: itemResource,
      });

      for (const count of [1, 3, 100]) {
        await t.test(
          `${count} selected records retain the stock counter and other actions without deletion controls`,
          async () => {
            reset();
            await open(listPath + '?perPage=100');
            if (count === 100) await page.click('thead input[type="checkbox"]');
            else for (let id = 1; id <= count; id++) await select(id);
            await page.waitForSelector('caption [data-testid="action-keepSelection"]');
            await page.waitForFunction(
              (n) => document.querySelector('caption')?.textContent.includes(String(n)),
              {},
              count,
            );
            await noNativeDeletionControls();
            assert.equal(await page.$$eval('caption [data-testid="action-keepSelection"]', (nodes) => nodes.length), 1);
            assert.deepEqual(removed, []);
            assert.deepEqual(bulkGets, []);
            assert.deepEqual(bulkPosts, []);
            assert.equal(storage.get(slc_item_catalog).size, 105);
          },
        );
      }

      await t.test('filtered selections preserve records and have no deletion controls', async () => {
        reset();
        await open(`${listPath}?filters.platform_name=Beta`);
        assert.equal(await page.$$eval('tbody [data-id]', (nodes) => nodes.length), 5);
        await select(102);
        await select(104);
        await page.waitForSelector('caption [data-testid="action-keepSelection"]');
        await noNativeDeletionControls();
        assert.deepEqual(bulkGets, []);
        assert.deepEqual(bulkPosts, []);
        assert.deepEqual(removed, []);
        assert.equal(storage.get(slc_item_catalog).size, 105);
      });

      await t.test('List, Show and Edit navigation preserves numeric routing without deletion controls', async () => {
        reset();
        await open(listPath + '?page=2');
        await page.click('[data-id="42"] [data-testid="actions-dropdown"]');
        await page.click('[data-id="42"] .splice-admin-row-action-links [data-testid="action-edit"]');
        await page.waitForSelector('input[name="title"]');
        await page.click('[data-testid="action-show"]');
        await page.waitForFunction(() => location.pathname.endsWith('/records/42/show'));
        await page.waitForSelector('[data-testid="property-show-title"]');
        await page.waitForFunction(() =>
          document.querySelector('[data-testid="property-show-title"]')?.textContent.includes('Exercise 042'),
        );
        assert.match(await page.content(), /Exercise 042/);
        await noNativeDeletionControls();
        await page.click('[data-testid="action-edit"]');
        await page.waitForFunction(() => location.pathname.endsWith('/records/42/edit'));
        await page.waitForFunction(() => document.querySelector('input[name="title"]')?.value === 'Exercise 042');
        await noNativeDeletionControls();
        await page.locator('[data-css="slc_item_catalog-edit-breadcrumbs"] a:nth-child(2)').click();
        await noNativeDeletionControls();
        assert.equal(storage.get(slc_item_catalog).get(42).persistentID, fixturePid(42));
      });

      await t.test('mobile list and selection have no deletion controls', async () => {
        reset();
        try {
          await page.setViewport({ width: 375, height: 900 });
          await open();
          await noNativeDeletionControls();
          await select(1);
          await page.waitForSelector('caption [data-testid="action-keepSelection"]');
          await noNativeDeletionControls();
          assert.deepEqual(removed, []);
          assert.deepEqual(bulkGets, []);
          assert.deepEqual(bulkPosts, []);
        } finally {
          await page.setViewport({ width: 1440, height: 1000 });
        }
      });

      await t.test(
        'all catalogs deny direct delete and bulkDelete HTTP GET/POST without database or index side effects',
        async () => {
          reset();
          const snapshot = () => [...storage].map(([model, rows]) => [model.name, [...rows]]);
          const before = structuredClone(snapshot());
          async function assertForbidden(response) {
            // AdminJS serializes its access denial as an error notice with HTTP 200.
            assert.equal(response.status, 200);
            const body = await response.json();
            assert.equal(body.notice.type, 'error');
            assert.equal(body.record.baseError.type, 'ForbiddenError');
            assert.deepEqual(body.record.params, {});
            assert.deepEqual(body.records, []);
          }
          for (const resourceId of catalogIds) {
            for (const method of ['GET', 'POST']) {
              const response = await fetch(`${base}/admin/api/resources/${resourceId}/records/42/delete`, { method });
              await assertForbidden(response);
              for (const count of [1, 3, 100]) {
                const ids = Array.from({ length: count }, (_, i) => i + 1).join(',');
                const response = await fetch(
                  `${base}/admin/api/resources/${resourceId}/bulk/bulkDelete?recordIds=${ids}`,
                  {
                    method,
                  },
                );
                await assertForbidden(response);
              }
            }
          }
          assert.deepEqual(snapshot(), before);
          assert.deepEqual(indexWrites, []);
          assert.deepEqual(removed, []);
          assert.deepEqual(otherRemovals, []);
        },
      );

      await t.test(
        'unrelated SearchAlias retains stock individual and bulk deletion on isolated fixtures',
        async () => {
          reset();
          await open('/admin/resources/SearchAlias');
          await page.waitForSelector('[data-id="1"] input[type="checkbox"]');
          await select(1);
          await page.waitForSelector('caption [data-testid="action-bulkDelete"]');
          await page.click('[data-id="1"] [data-testid="actions-dropdown"]');
          await page.waitForSelector('[data-id="1"] [data-testid="action-delete"]', { visible: true });
          const actions = admin.findResource('SearchAlias').decorate().actions;
          for (const name of ['list', 'show', 'edit', 'new', 'delete', 'bulkDelete']) {
            assert.equal(actions[name].action.handler, AdminJS.ACTIONS[name].handler);
            assert.equal(actions[name].isAccessible({}), true);
            assert.equal(actions[name].isVisible({}), true);
          }
          for (const model of [SearchAlias]) {
            // Use the configured resource IDs rather than relying on display labels.
            const resource = admin.findResource('SearchAlias');
            const resourceId = resource.id();
            for (const bulk of [false, true]) {
              storage.get(model).set(1, { id: 1, term: 'tree', synonym: 'trees', is_active: 1 });
              const request = {
                params: { resourceId, recordId: '1', action: bulk ? 'bulkDelete' : 'delete' },
                query: { recordIds: '1' },
                method: 'get',
              };
              const run = (request) => (bulk ? api.bulkAction(request, {}) : api.recordAction(request, {}));
              await run(request);
              assert.equal(storage.get(model).has(1), true);
              const response = await run({ ...request, method: 'post' });
              assert.equal(response.notice.type, 'success');
              assert.equal(storage.get(model).has(1), false);
            }
          }
          assert.equal(otherRemovals.length, 2);
          assert.deepEqual(removed, []);
          assert.equal(storage.get(slc_item_catalog).size, 105);
        },
      );

      await t.test('removed global action is inaccessible over HTTP, including POST', async () => {
        for (const id of catalogIds) {
          for (const method of ['GET', 'POST']) {
            const response = await fetch(`${base}/admin/api/resources/${id}/actions/deleteAll`, { method });
            assert.ok(response.status >= 400);
          }
        }
        assert.deepEqual(removed, []);
      });
      assert.deepEqual(errors, [], 'AdminJS navigation should produce no browser exceptions');
    } finally {
      process.chdir(root);
      if (browser) await browser.close();
      if (server) await new Promise((done) => server.close(done));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
