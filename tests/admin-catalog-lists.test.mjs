import { checkActionMenu } from './helpers/admin-action-menu.mjs';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import formidable from 'express-formidable';
import puppeteer from 'puppeteer';
import { checkCatalogScroll, syntheticDatasetRows } from './helpers/admin-list-scroll.mjs';

// Shared fixture harness exercises the real AdminJS UI/API and public GET controllers.
// No app startup, database connection, real write query, or external network is permitted.
test(
  'all catalog lists share fields, native actions, paged queries and responsive presentation',
  { timeout: 300000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'splice-catalog-lists-')));
    const mode = process.env.ADMIN_CATALOG_BUILD_MODE || 'production';
    process.env.ADMIN_JS_TMP_DIR = directory;
    process.env.NODE_ENV = mode;
    let browser, server;
    try {
      const { default: AdminJS, ApiController, Router } = await import('adminjs');
      const { default: AdminJSExpress, buildAssets, buildRoutes } = await import('@adminjs/express');
      const { componentsBundler, generateUserComponentEntry } = await import('adminjs/bundler');
      const { AppDataSource } = await import('../src/db/data-source.ts');
      const { slc_item_catalog } = await import('../src/db/entities/SLCItemCatalog.ts');
      const { slc_tools_catalog } = await import('../src/db/entities/SLCToolsCatalog.ts');
      const { dataset_catalog } = await import('../src/db/entities/DatasetCatalog.ts');
      const { slc_bundle_catalog } = await import('../src/db/entities/SLCBundleCatalog.ts');
      const { bundle_contents } = await import('../src/db/entities/BundleContents.ts');
      const { bundleRelationships } = await import('../src/services/BundleRelationshipService.ts');
      const { meilisearchService } = await import('../src/services/MeilisearchService.ts');
      let mutationMode = 'normal',
        role = 'admin',
        failList = false,
        delayedList = null,
        listDelay = 0,
        releaseMutation,
        mutationStarted;
      const mutations = [];
      const configs = [
        {
          key: 'content',
          model: slc_item_catalog,
          name: 'Content Catalog',
          nameField: 'title',
          source: 'platform_name',
          license: 'license',
          base: '/catalog',
          count: 107,
          columns: ['id', 'title', 'platform_name', 'license'],
          headings: ['#', 'ID', 'Title', 'Platform', 'License', 'Action'],
        },
        {
          key: 'tools',
          model: slc_tools_catalog,
          name: 'Tools Catalog',
          nameField: 'platform_name',
          source: 'url',
          license: 'license',
          base: '/toolcatalog',
          count: 63,
          columns: ['id', 'platform_name', 'url', 'license'],
          headings: ['#', 'ID', 'Platform Name', 'URL', 'License', 'Action'],
        },
        {
          key: 'dataset',
          model: dataset_catalog,
          name: 'Dataset Catalog',
          nameField: 'title',
          source: 'resource_url',
          license: 'rights',
          base: '/datasetcatalog',
          count: 54,
          columns: ['id', 'title', 'resource_url', 'rights'],
          headings: ['#', 'ID', 'Title', 'Source', 'Rights', 'Action'],
        },
      ];
      const fixtureNames = {
        content: [
          '2D Arrays Review Questions',
          '3-Satisfiability Proficiency Exercise',
          'A Heap Example',
          'Abstract Data Types Overview',
          'Binary Search Tree Exercise',
        ],
        tools: ['OpenDSA', 'CodeWorkout', 'Runestone Academy', 'CS Materials', 'SPLICE Learning Tools'],
        dataset: [
          'Programming Process Data',
          'CS Education Research Collection',
          'Introductory Programming Study',
          'Learning Analytics Dataset',
          'Student Code Submissions',
        ],
      };
      const secret = 'PRIVATE_LTI_CREDENTIAL_DO_NOT_RENDER';
      const storage = new Map(),
        queries = [],
        publicQueries = [],
        publicRequests = [];
      await AppDataSource.buildMetadatas();
      AppDataSource.createQueryRunner = () => {
        throw new Error('Real database access forbidden');
      };
      for (const config of configs) {
        const rows = Array.from({ length: config.count }, (_, index) => ({
          id: 10001 + index,
          [config.nameField]: `${fixtureNames[config.key][index % 5]}${index >= 5 ? ` ${index + 1}` : ''}`,
          [config.source]:
            config.key === 'content'
              ? 'OpenDSA'
              : `https://example.test/${config.key}/source/${index + 1}/complete-url-and-metadata`,
          [config.license]: index % 3 ? 'CC BY 4.0' : 'https://example.test/license/complete-license-and-metadata',
          description: `Complete ${config.key} authorized description`,
          ...(config.key === 'content' ? { persistentID: `https://example.test/persistent/${index + 1}` } : {}),
          ...(config.key === 'tools' ? { catalog_type: 'SLCToolsCatalog', lti_credentials: secret } : {}),
          ...(config.key === 'dataset'
            ? {
                dataset_name: null,
                publisher: 'Research repository',
                contributors: [{ displayName: 'Fixture researcher' }],
                fairness_score_text: 'Complete authorized metadata',
              }
            : {}),
        }));
        storage.set(config.model, rows);
        const matches = (where = {}) =>
          rows.filter((row) =>
            Object.entries(where).every(([key, value]) =>
              value?.type === 'in'
                ? value.value.some((entry) => String(entry) === String(row[key]))
                : value?.type === 'like'
                  ? String(row[key]).includes(value.value.slice(1, -1))
                  : String(row[key]) === String(value),
            ),
          );
        config.model.find = async (options = {}) => {
          queries.push({ resourceId: config.model.name, ...options });
          if (failList) throw new Error('Fixture list unavailable');
          const [key, direction] = Object.entries(options.order || { id: 'ASC' })[0];
          const result = matches(options.where)
            .sort(
              (a, b) =>
                String(a[key]).localeCompare(String(b[key]), undefined, { numeric: true }) *
                (direction === 'DESC' ? -1 : 1),
            )
            .slice(options.skip || 0, (options.skip || 0) + options.take)
            .map((row) => Object.assign(new config.model(), row));
          if (listDelay) await new Promise((done) => setTimeout(done, listDelay));
          if (delayedList) {
            const hold = delayedList;
            delayedList = null;
            hold.started();
            await hold.promise;
            if (hold.fail) throw new Error('Superseded fixture read failed');
          }
          return result;
        };
        config.model.count = async (options = {}) => matches(options.where).length;
        config.model.findBy = async (where) => matches(where).map((row) => Object.assign(new config.model(), row));
        config.model.findOneBy = async (where) => {
          const row = matches(where)[0];
          return row ? Object.assign(new config.model(), row) : null;
        };
      }
      AppDataSource.getRepository = (entity) => ({
        metadata: AppDataSource.getMetadata(entity),
        find: async ({ where }) => {
          // Transactional relationship lookups are independent of the simulated list API failure.
          if (entity === slc_bundle_catalog || entity === bundle_contents) return [];
          assert.equal(entity, slc_item_catalog);
          return storage.get(entity).filter((row) => where.persistentID.value.includes(row.persistentID));
        },
        delete: async () => assert.equal(entity, bundle_contents, 'Only in-memory fixture memberships may be cleared here'),
        findOneBy: async (where) => {
          publicQueries.push({ resourceId: entity.name, where });
          assert.ok(storage.has(entity));
          const row = storage.get(entity).find((row) => row.id === where.id);
          return row ? Object.assign(new entity(), row) : null;
        },
        findOne: async ({ where }) => AppDataSource.getRepository(entity).findOneBy(where),
        remove: async (item, options) => {
          const rows = storage.get(entity);
          const index = rows.findIndex((row) => row.id === item.id);
          assert.ok(index >= 0);
          rows.splice(index, 1);
          if (entity === slc_item_catalog && options?.listeners !== false) await item.removeFromMeilisearch();
        },
      });
      AppDataSource.transaction = async (callback) => callback({ getRepository: AppDataSource.getRepository });
      t.mock.method(bundleRelationships, 'transaction', (work) => AppDataSource.transaction(work));
      meilisearchService.deleteItem = async () => {};
      meilisearchService.deleteDocument = async () => {
        if (mutationMode === 'search-failure') throw new Error('Fixture search cleanup failure');
        return { taskUid: 1 };
      };
      let admin,
        watches = 0;
      const originalBuildRouter = AdminJSExpress.buildRouter,
        originalWatch = AdminJS.prototype.watch;
      AdminJSExpress.buildRouter = (configured) => {
        admin = configured;
        return express.Router();
      };
      AdminJS.prototype.watch = async () => {
        watches++;
      };
      try {
        (await import('../src/admin-panel/adminjs-setup.ts')).setup();
      } finally {
        AdminJSExpress.buildRouter = originalBuildRouter;
        AdminJS.prototype.watch = originalWatch;
      }
      assert.equal(watches, mode === 'production' ? 0 : 1);
      const api = new ApiController({ admin });
      await t.test(
        'resource configuration preserves native handlers, identifiers, metadata and deletion denial',
        async () => {
          for (const resource of admin.resources)
            assert.equal(
              resource.decorate().actions.list.action.component === 'SpliceResourceList',
              ['ValidationJob', 'ValidationJobConstraint', 'SearchAlias', 'slc_bundle_catalog'].includes(resource.id()) ||
                configs.some((c) => c.model.name === resource.id()),
            );
          for (const config of configs) {
            const resourceId = config.model.name,
              resource = admin.findResource(resourceId);
            assert.equal(resource.idName(), 'id');
            assert.deepEqual(
              resource
                .decorate()
                .getListProperties()
                .map((p) => p.name()),
              config.columns,
            );
            assert.ok(!config.columns.includes('lti_credentials'));
            for (const action of ['list', 'show', 'edit', 'new', 'delete', 'bulkDelete']) {
              const decorated = resource.decorate().actions[action];
              assert.equal(decorated.action.handler, AdminJS.ACTIONS[action].handler);
              assert.equal(decorated.isAccessible({}), !['delete', 'bulkDelete'].includes(action));
            }
            for (const size of [undefined, 10, 25, 50, 100]) {
              const result = await api.resourceAction(
                { params: { resourceId, action: 'list' }, query: size ? { perPage: size } : {}, method: 'get' },
                {},
              );
              assert.equal(result.meta.perPage, size || 25);
              assert.equal(result.meta.total, config.count);
              assert.equal(result.records.length, Math.min(size || 25, config.count));
              assert.equal(queries.at(-1).take, size || 25);
            }
            for (const action of ['show', 'edit']) {
              const result = await api.recordAction(
                { params: { resourceId, action, recordId: '10001' }, method: 'get' },
                {},
              );
              assert.equal(result.record.params.description, `Complete ${config.key} authorized description`);
              if (config.key === 'tools') assert.equal(result.record.params.lti_credentials, secret);
              if (config.key === 'dataset')
                assert.equal(result.record.params.fairness_score_text, 'Complete authorized metadata');
            }
          }
        },
      );
      const entry = join(directory, 'entry.js');
      await writeFile(entry, generateUserComponentEntry(admin, directory));
      componentsBundler.setInputOption('input', entry).setOutputOption('file', join(directory, 'bundle.js'));
      await componentsBundler.build(); // Use the actual development or production bundler configuration.
      const app = express(),
        router = express.Router();
      app.use(express.json());
      app.use((req, res, next) => {
        req.oidc = { isAuthenticated: () => role !== 'anonymous', user: { 'https://roles': [role] } };
        res.locals.isAdmin = true;
        next();
      });
      const { default: catalogRoutes } = await import('../src/routes/catalog.ts');
      const { default: toolsRoutes } = await import('../src/routes/toolsCatalog.ts');
      const { default: datasetRoutes } = await import('../src/routes/datasetCatalog.ts');
      for (const config of configs)
        app.post(`${config.base}/:id`, async (req, res, next) => {
          mutations.push({ path: req.path, headers: req.headers, body: req.body });
          if (mutationMode === 'hold')
            await new Promise((done) => {
              releaseMutation = done;
              mutationStarted?.();
            });
          if (mutationMode === 'dependency')
            return res
              .status(409)
              .json({ success: false, message: 'Related records prevent deletion of this record.' });
          if (mutationMode === 'server-error')
            return res.status(500).json({ success: false, message: 'Deletion could not be confirmed.' });
          if (mutationMode === 'mismatch') return res.json({ success: true, deleted: true, id: 1 });
          if (mutationMode === 'invalid-json') return res.type('html').send('<h1>Gateway failure</h1>');
          if (mutationMode === 'lost-empty') {
            // Chrome may retry an empty HTTP response internally. Run the real handler on
            // every attempt: the first removes the row, later attempts return 404.
            res.json = () => {
              res.destroy();
              return res;
            };
            return next();
          }
          if (mutationMode === 'lost-response') {
            const rows = storage.get(config.model);
            rows.splice(
              rows.findIndex((row) => row.id === Number(req.params.id)),
              1,
            );
            // Lose the response after headers arrive: the mutation committed but its outcome is unreadable.
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.flushHeaders();
            res.write('{');
            return setImmediate(() => res.destroy());
          }
          next();
        });
      const { ViewController } = await import('../src/controllers/ViewController.ts');
      const views = new ViewController();
      app.use((req, res, next) => {
        if (configs.some((config) => req.path.startsWith(`${config.base}/item/`))) {
          publicRequests.push([req.method, req.path]);
          res.render = (view, data) => res.json({ view, id: data.item?.id ?? data.tool?.id ?? data.dataset?.id });
        }
        next();
      });
      app.use('/catalog', catalogRoutes);
      app.use('/toolcatalog', toolsRoutes);
      app.use('/datasetcatalog', datasetRoutes);
      app.get('/toolcatalog/item/:id', (req, res) => views.toolItemView(req, res));
      app.get('/datasetcatalog/item/:id', (req, res) => views.datasetItemView(req, res));
      app.use(express.static(resolve('src/public')));
      router.use(formidable());
      buildAssets({ admin, router, assets: Router.assets, routes: Router.routes });
      buildRoutes({ admin, router, routes: Router.routes });
      app.use('/admin', router);
      server = await new Promise((done) => {
        const listener = app.listen(0, '127.0.0.1', () => done(listener));
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      process.env.baseURL = base;
      browser = await puppeteer.launch({
        executablePath: process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        headless: true,
      });
      const page = await browser.newPage(),
        errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', (request) => (request.url().startsWith(base) ? request.continue() : request.abort()));
      const ready = () =>
        page.waitForFunction(
          () => document.querySelector('.splice-admin-list-card')?.getAttribute('aria-busy') === 'false',
        );
      for (const config of configs) {
        const resourceId = config.model.name,
          path = `/admin/resources/${resourceId}`;
        const open = async (query = '') => {
          await page.goto(base + path + query, { waitUntil: 'networkidle0' });
          await ready();
        };
        const show = `[data-id="10001"] [data-property-name="${config.nameField}"] a`;
        if (!process.env.ADMIN_LIST_SCROLL_SKIP)
          await checkCatalogScroll({
            t,
            page,
            config,
            rows: storage.get(config.model),
            open,
            ready,
            setDelay: (value) => {
              listDelay = value;
            },
          });
        if (process.env.ADMIN_LIST_SCROLL_ONLY) continue;
        await t.test(
          `${config.name}: shared top-layer menu escapes clipping and opens upward without layout shifts`,
          async () => {
            for (const width of [1440, 390, 320]) {
              await page.setViewport({ width, height: 650 });
              await open();
              await checkActionMenu({ page, upward: true });
            }
          },
        );
        await t.test(
          `${config.name}: fields, counts, native name/menu actions, Create and cancellable catalog deletion`,
          async () => {
            await page.setViewport({ width: 1440, height: 1100 });
            await open();
            assert.equal(await page.$eval('h1', (el) => el.textContent), config.name);
            assert.deepEqual(
              await page.$$eval('thead th:not(:first-child)', (els) => els.map((el) => el.textContent.trim())),
              config.headings,
            );
            assert.match(
              await page.$eval('.splice-admin-list-summary', (el) => el.textContent),
              new RegExp(`${config.count} records.*Showing 1–25 of ${config.count} records`),
            );
            assert.equal(await page.$('input[type="checkbox"]'), null);
            assert.ok(
              !(await page.content()).includes(secret),
              'credentials never render into list markup or tooltips',
            );
            assert.equal(await page.$eval(show, (el) => el.getAttribute('href')), `${path}/records/10001/show`);
            await page.click(show);
            await page.waitForSelector('[data-testid="property-show-description"]');
            assert.match(page.url(), /records\/10001\/show/);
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
            await open();
            await page.click('[data-id="10001"] summary');
            await page.locator('[data-id="10001"] .splice-admin-row-action-links [data-testid="action-edit"]').click();
            await page.waitForSelector(`input[name="${config.nameField}"]`);
            assert.match(page.url(), /records\/10001\/edit/);
            if (config.key === 'tools')
              assert.equal(await page.$eval('input[name="lti_credentials"]', (el) => el.value), secret);
            await open();
            await page.click('[data-id="10001"] summary');
            const deleteLink = '[data-id="10001"] [data-testid="catalog-record-delete"]';
            assert.equal(await page.$eval(deleteLink, (el) => el.tagName), 'BUTTON');
            const before = structuredClone([...storage.values()]),
              requestIndex = publicRequests.length;
            await page.click(deleteLink);
            await page.waitForSelector('dialog[open]');
            assert.match(await page.$eval('dialog', (el) => el.textContent), /Record ID: 10001/);
            await page.keyboard.press('Escape');
            await page.waitForFunction(() => !document.querySelector('dialog[open]'));
            assert.equal(new URL(page.url()).pathname, path);
            assert.deepEqual(publicRequests.slice(requestIndex), []);
            assert.deepEqual([...storage.values()], before);
            await open();
            await page.locator('.splice-admin-list-actions [data-testid="action-new"]').click();
            await page.waitForSelector(`input[name="${config.nameField}"]`);
            assert.match(page.url(), /actions\/new/);
          },
        );
        await t.test(
          `${config.name}: shared modal, keyboard, responsive layout and cancellation never POST`,
          async () => {
            const screenshots =
              process.env.ADMIN_DELETE_SCREENSHOT_DIR || join(tmpdir(), 'splice-admin-direct-delete', 'screenshots');
            await mkdir(screenshots, { recursive: true });
            const before = mutations.length;
            for (const width of [1440, 390, 320]) {
              await page.setViewport({ width, height: 1000 });
              await open();
              await page.$eval('.splice-admin-list-table', (el) => (el.scrollLeft = el.scrollWidth));
              await page.focus('[data-id="10001"] summary');
              await page.keyboard.press('Enter');
              for (let step = 0; step < 3; step++) await page.keyboard.press('Tab');
              assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Delete');
              await page.keyboard.press('Enter');
              await page.waitForSelector('dialog[open]');
              assert.equal(await page.$$eval('dialog', (els) => els.length), 1);
              assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Cancel');
              const text = await page.$eval('dialog', (el) => el.textContent);
              assert.ok(text.includes(storage.get(config.model)[0][config.nameField]));
              assert.match(text, /Record ID: 10001/);
              assert.equal(text.includes('search index'), config.key === 'content');
              assert.equal(await page.$eval('dialog', (el) => el.getAttribute('aria-modal')), 'true');
              const layout = await page.$eval('dialog', (el) => {
                const rect = el.getBoundingClientRect();
                return { left: rect.left, right: rect.right, overflow: el.scrollWidth > el.clientWidth };
              });
              assert.ok(layout.left >= 0 && layout.right <= width);
              assert.equal(layout.overflow, false);
              await page.keyboard.press('Tab');
              assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Delete 1 record');
              for (let step = 0; step < 6; step++) {
                await page.keyboard.press('Tab');
                assert.ok(
                  await page.evaluate(
                    () => !!document.activeElement.closest('dialog') || document.activeElement === document.body,
                  ),
                );
              }
              if (width !== 320)
                await page.screenshot({
                  path: join(screenshots, `${config.key}-delete-confirm-${width}.png`),
                  fullPage: true,
                });
              await page.keyboard.press('Escape');
              await page.waitForFunction(() => !document.querySelector('dialog[open]'));
              await page.waitForFunction(() => document.activeElement?.tagName === 'SUMMARY');
              await page.click('[data-id="10001"] summary');
              await page.click('[data-id="10001"] [data-testid="catalog-record-delete"]');
              await page.waitForSelector('dialog[open]');
              await page.click('dialog footer button:first-child');
              await page.waitForFunction(() => !document.querySelector('dialog[open]'));
              assert.equal(new URL(page.url()).pathname, path);
            }
            assert.equal(mutations.length, before);
            await page.setViewport({ width: 1440, height: 1100 });
          },
        );
        const capture = async (name) => {
          const directory =
            process.env.ADMIN_DELETE_SCREENSHOT_DIR || join(tmpdir(), 'splice-admin-direct-delete', 'screenshots');
          await mkdir(directory, { recursive: true });
          await page.screenshot({ path: join(directory, `${config.key}-${name}.png`), fullPage: true });
        };
        const openDeletion = async (id = 10001) => {
          await page.click(`[data-id="${id}"] summary`);
          await page.click(`[data-id="${id}"] [data-testid="catalog-record-delete"]`);
          await page.waitForSelector('dialog[open]');
        };
        const finishDeletion = async () => {
          await page.click('dialog .splice-admin-delete-confirm');
          await page.waitForFunction(() => !document.querySelector('dialog[open]'));
          await ready();
          return page.$eval('[data-testid="catalog-delete-feedback"]', (el) => el.textContent);
        };
        await t.test(
          `${config.name}: exact secure POST, captured numeric ID, duplicate prevention and preserved list state`,
          async () => {
            const rows = storage.get(config.model),
              original = structuredClone(rows);
            const filter =
              config.key === 'content'
                ? 'platform_name=OpenDSA'
                : config.key === 'tools'
                  ? 'catalog_type=SLCToolsCatalog'
                  : 'publisher=Research';
            const query = `?page=2&perPage=10&sortBy=id&direction=desc&filters.${filter}`;
            try {
              await open(query);
              const id = await page.$eval('tbody [data-id]', (el) => Number(el.dataset.id));
              await openDeletion(id);
              const captured = await page.$eval('.splice-admin-delete-title', (el) => el.textContent);
              rows.find((row) => row.id === id)[config.nameField] = 'Updated after confirmation opened';
              assert.equal(await page.$eval('.splice-admin-delete-title', (el) => el.textContent), captured);
              const before = mutations.length;
              mutationMode = 'hold';
              const received = new Promise((done) => (mutationStarted = done));
              await page.evaluate(() => {
                const button = document.querySelector('dialog .splice-admin-delete-confirm');
                button.click();
                button.click();
              });
              await received;
              assert.equal(mutations.length, before + 1);
              assert.ok(
                rows.some((row) => row.id === id),
                'no optimistic record removal',
              );
              assert.equal(await page.$eval('dialog .splice-admin-delete-confirm', (el) => el.disabled), true);
              assert.match(await page.$eval('dialog', (el) => el.textContent), /Deleting\.\.\./);
              assert.equal(await page.$eval('dialog footer button:first-child', (el) => el.disabled), true);
              assert.equal(await page.$eval('.splice-admin-list-card', (el) => el.inert), true);
              await page.keyboard.press('Escape');
              assert.ok(await page.$('dialog[open]'));
              await capture('delete-pending');
              releaseMutation();
              await page.waitForFunction(() => !document.querySelector('dialog[open]'));
              await ready();
              assert.equal(
                rows.some((row) => row.id === id),
                false,
              );
              assert.equal(mutations.at(-1).path, `${config.base}/${id}`);
              assert.equal(mutations.at(-1).headers.origin, base);
              assert.equal(mutations.at(-1).headers['x-splice-csrf'], '1');
              assert.match(mutations.at(-1).headers['content-type'], /^application\/json/);
              assert.equal(mutations.at(-1).headers['sec-fetch-site'], 'same-origin');
              assert.deepEqual(mutations.at(-1).body, {});
              assert.equal(new URL(page.url()).search, query);
              assert.match(
                await page.$eval('[data-testid="catalog-delete-feedback"]', (el) => el.textContent),
                /Record deleted successfully/,
              );
              await page.waitForFunction(() => document.activeElement?.classList.contains('splice-admin-list-table'));
            } finally {
              mutationMode = 'normal';
              mutationStarted = null;
              rows.splice(0, rows.length, ...original);
            }
          },
        );
        for (const rejectedRole of ['anonymous', 'contributor'])
          await t.test(`${config.name}: ${rejectedRole} deletion rejection keeps the record`, async () => {
            await open();
            await openDeletion();
            const before = mutations.length;
            role = rejectedRole;
            try {
              assert.match(await finishDeletion(), /Deletion was not authorized/);
              assert.ok(storage.get(config.model).some((row) => row.id === 10001));
              assert.equal(mutations.length, before + 1);
            } finally {
              role = 'admin';
            }
          });
        if (config.key !== 'content')
          await t.test(`${config.name}: dependency rejection is distinct from an uncertain outcome`, async () => {
            await open();
            await openDeletion();
            mutationMode = 'dependency';
            try {
              assert.match(await finishDeletion(), /Related records prevent deletion/);
              assert.equal(
                await page.$eval('[data-testid="catalog-delete-feedback"]', (el) =>
                  el.classList.contains('splice-admin-delete-feedback-rejected'),
                ),
                true,
              );
              assert.ok(storage.get(config.model).some((row) => row.id === 10001));
            } finally {
              mutationMode = 'normal';
            }
          });
        for (const mode of ['lost-empty', 'lost-response', 'server-error', 'mismatch', 'invalid-json'])
          await t.test(`${config.name}: ${mode} stays uncertain and never replays deletion`, async () => {
            const rows = storage.get(config.model),
              original = structuredClone(rows);
            try {
              await open();
              await openDeletion();
              mutationMode = mode;
              await page.evaluate(() => {
                const transport = window.fetch;
                window.catalogMutationCalls = 0;
                window.fetch = (input, options) => {
                  if (options?.method === 'POST') window.catalogMutationCalls++;
                  return transport(input, options);
                };
              });
              const before = mutations.length;
              assert.match(await finishDeletion(), /Deletion could not be confirmed/);
              const attempts = mutations.length;
              assert.equal(await page.evaluate(() => window.catalogMutationCalls), 1);
              if (mode === 'lost-empty') assert.ok(attempts >= before + 1);
              else assert.equal(attempts, before + 1);
              const committed = ['lost-empty', 'lost-response'].includes(mode);
              assert.equal(
                rows.some((row) => row.id === 10001),
                !committed,
              );
              assert.equal(rows.length, original.length - Number(committed));
              await page.click('.splice-admin-refresh-list');
              await ready();
              assert.equal(mutations.length, attempts);
              assert.equal(await page.evaluate(() => window.catalogMutationCalls), 1);
              if (!committed) {
                await page.click('[data-id="10001"] summary');
                assert.equal(
                  await page.$eval('[data-id="10001"] [data-testid="catalog-record-delete"]', (el) => el.disabled),
                  true,
                );
              }
            } finally {
              mutationMode = 'normal';
              rows.splice(0, rows.length, ...original);
            }
          });
        await t.test(`${config.name}: record deleted elsewhere reports absence without claiming success`, async () => {
          const rows = storage.get(config.model),
            original = structuredClone(rows);
          try {
            await open();
            await openDeletion();
            rows.splice(0, 1);
            assert.match(await finishDeletion(), /Record no longer exists/);
            assert.equal(await page.$('[data-id="10001"]'), null);
          } finally {
            rows.splice(0, rows.length, ...original);
          }
        });
        if (config.key === 'content')
          await t.test(
            'Content: confirmed database deletion with failed search cleanup offers no mutation recovery',
            async () => {
              const rows = storage.get(config.model),
                original = structuredClone(rows);
              try {
                await open();
                await openDeletion();
                mutationMode = 'search-failure';
                const before = mutations.length;
                assert.match(
                  await finishDeletion(),
                  /Database deletion succeeded.*search-index cleanup could not be confirmed/,
                );
                assert.equal(await page.$('[data-id="10001"]'), null);
                assert.doesNotMatch(
                  await page.$eval('.splice-admin-resource-list', (el) => el.textContent),
                  /Retry search cleanup|recoveryToken/,
                );
                await page.click('.splice-admin-refresh-list');
                await ready();
                assert.equal(mutations.length, before + 1);
              } finally {
                mutationMode = 'normal';
                rows.splice(0, rows.length, ...original);
              }
            },
          );
        await t.test(
          `${config.name}: failed refresh clears loading, preserves deletion feedback and blocks deletion`,
          async () => {
            const rows = storage.get(config.model),
              original = structuredClone(rows);
            try {
              await open();
              await openDeletion();
              failList = true;
              const before = mutations.length;
              assert.match(await finishDeletion(), /Record deleted successfully/);
              assert.equal(await page.$eval('.splice-admin-list-card', (el) => el.dataset.stale), 'true');
              assert.ok(await page.$('.splice-admin-list-stale'));
              await capture('refresh-failed');
              await page.click('tbody summary');
              assert.equal(await page.$eval('tbody [data-testid="catalog-record-delete"]', (el) => el.disabled), true);
              failList = false;
              await page.click('.splice-admin-refresh-list');
              await ready();
              assert.equal(await page.$eval('.splice-admin-list-card', (el) => el.dataset.stale), 'false');
              assert.equal(await page.$('[data-id="10001"]'), null);
              assert.match(
                await page.$eval('[data-testid="catalog-delete-feedback"]', (el) => el.textContent),
                /Record deleted successfully/,
              );
              assert.equal(mutations.length, before + 1);
            } finally {
              failList = false;
              rows.splice(0, rows.length, ...original);
            }
          },
        );
        for (const fail of [false, true])
          await t.test(
            `${config.name}: stale list ${fail ? 'failures' : 'responses'} cannot overwrite newer sorting`,
            async () => {
              await open('?perPage=10');
              let release, started;
              const seen = new Promise((done) => (started = done));
              delayedList = { promise: new Promise((done) => (release = done)), started, fail };
              try {
                await page.click('thead [data-property-name="id"] a');
                await seen;
                await page.click('thead [data-property-name="id"] a');
                await ready();
                const currentId = await page.$eval('tbody [data-id]', (el) => el.dataset.id);
                const response = page.waitForResponse(
                  (res) => res.url().includes('/actions/list') && res.url().includes('direction=desc'),
                );
                release();
                await response;
                await page.evaluate(
                  () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
                );
                assert.equal(await page.$eval('tbody [data-id]', (el) => el.dataset.id), currentId);
                assert.equal(await page.$('.splice-admin-list-stale'), null);
              } finally {
                release();
                delayedList = null;
              }
            },
          );
        await t.test(`${config.name}: final-page and final-record deletion clamp authoritative totals`, async () => {
          const rows = storage.get(config.model),
            original = structuredClone(rows);
          try {
            rows.splice(11);
            await open('?page=2&perPage=10&sortBy=id&direction=asc');
            await openDeletion(10011);
            await finishDeletion();
            await ready();
            assert.equal(new URL(page.url()).searchParams.get('page'), '1');
            assert.equal(new URL(page.url()).searchParams.get('perPage'), '10');
            assert.equal(await page.$$eval('tbody [data-id]', (els) => els.length), 10);
            rows.splice(1);
            await open('?page=1&perPage=10&sortBy=id&direction=asc');
            await openDeletion();
            await finishDeletion();
            assert.match(
              await page.$eval('.splice-admin-list-summary', (el) => el.textContent),
              /0 records.*Showing 0–0 of 0/,
            );
            assert.equal(await page.$$eval('tbody [data-id]', (els) => els.length), 0);
            assert.equal(new URL(page.url()).searchParams.get('page'), '1');
          } finally {
            rows.splice(0, rows.length, ...original);
          }
        });
        await t.test(
          `${config.name}: server page sizes, sorting, filters, ranges and continuous numbering`,
          async () => {
            await open();
            for (const size of ['10', '25', '50', '100']) {
              await page.select('select[aria-label="Rows per page"]', size);
              await page.waitForFunction(
                (n) => document.querySelectorAll('tbody [data-id]').length === n,
                {},
                Math.min(Number(size), config.count),
              );
              await ready();
              assert.equal(queries.at(-1).take, Number(size));
              assert.equal(
                await page.$eval('tbody tr:last-child [data-row-number]', (el) => el.textContent),
                String(Math.min(Number(size), config.count)),
              );
            }
            await open('?page=2&perPage=25');
            assert.equal(queries.at(-1).skip, 25);
            assert.equal(await page.$eval('tbody [data-row-number]', (el) => el.textContent), '26');
            assert.match(await page.$eval('.splice-admin-list-summary', (el) => el.textContent), /Showing 26–50/);
            await page.locator('thead [data-property-name="id"] a').click();
            await page.waitForFunction(
              () =>
                document.querySelector('thead [data-property-name="id"]').getAttribute('aria-sort') === 'descending',
            );
            await ready();
            assert.equal(queries.at(-1).order.id, 'DESC');
            assert.equal(await page.$eval('tbody [data-row-number]', (el) => el.textContent), '26');
            await open('?perPage=10');
            await page.click(`[data-css="${resourceId}-filter-button"]`);
            await page.waitForSelector(`[data-css="${resourceId}-filter-drawer-button-apply"]`, { visible: true });
            const term = fixtureNames[config.key][0];
            await page.type(`input[name="filter-${config.nameField}"]`, term);
            await page.locator(`[data-css="${resourceId}-filter-drawer-button-apply"]`).click();
            const total = storage.get(config.model).filter((row) => row[config.nameField].includes(term)).length;
            await page.waitForFunction(
              (n) => document.querySelector('.splice-admin-list-summary')?.textContent.includes(`${n} records`),
              {},
              total,
            );
            await ready();
            assert.equal(queries.at(-1).take, 10);
            assert.match(page.url(), /perPage=10/);
            assert.equal(await page.$eval('tbody [data-row-number]', (el) => el.textContent), '1');
            await open(`?filters.${config.nameField}=Missing`);
            assert.match(
              await page.$eval('.splice-admin-list-summary', (el) => el.textContent),
              /0 records.*Showing 0–0/,
            );
          },
        );
        await t.test(
          `${config.name}: safe links, permissions, native deletion APIs and responsive screenshots`,
          async () => {
            await open();
            const external = `[data-id="10001"] [data-property-name="${config.license}"] a`;
            assert.equal(await page.$eval(external, (el) => el.target), '_blank');
            assert.equal(
              await page.$eval(`[data-id="10002"] [data-property-name="${config.license}"]`, (el) => el.textContent),
              'CC BY 4.0',
            );
            if (config.key !== 'content')
              assert.ok(await page.$(`[data-id="10001"] [data-property-name="${config.source}"] a`));
            const edit = admin.findResource(resourceId).decorate().actions.edit.action,
              original = edit.isAccessible;
            try {
              edit.isAccessible = false;
              await open();
              await page.click('[data-id="10001"] summary');
              assert.equal(await page.$('[data-id="10001"] [data-testid="action-edit"]'), null);
              assert.ok(await page.$('[data-id="10001"] .splice-admin-row-action-links [data-testid="action-show"]'));
            } finally {
              edit.isAccessible = original;
            }
            for (const method of ['GET', 'POST'])
              for (const endpoint of ['records/10001/delete', 'bulk/bulkDelete?recordIds=10001,10002']) {
                const result = await (
                  await fetch(`${base}/admin/api/resources/${resourceId}/${endpoint}`, { method })
                ).json();
                assert.equal(result.notice.type, 'error');
                assert.equal(result.record.baseError.type, 'ForbiddenError');
              }
            for (const width of [1440, 1024, 768, 390, 320]) {
              await page.setViewport({ width, height: 1100 });
              await open();
              const layout = await page.evaluate(() => {
                const content = document.querySelector('[data-css="app-content"]');
                return {
                  overflow: content.scrollWidth > content.clientWidth,
                  height: document.querySelector('tbody tr').getBoundingClientRect().height,
                };
              });
              assert.equal(layout.overflow, false, `${config.key} overflow at ${width}`);
              assert.ok(layout.height >= 44 && layout.height <= 48);
              assert.equal(
                await page.$eval('tbody [data-row-number]', (el) => getComputedStyle(el).whiteSpace),
                'nowrap',
              );
              await page.focus('[data-id="10001"] summary');
              await page.keyboard.press('Enter');
              await page.keyboard.press('Tab');
              assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'View');
              await page.keyboard.press('Escape');
              const screenshots =
                process.env.ADMIN_CATALOG_SCREENSHOT_DIR || join(tmpdir(), 'splice-admin-direct-delete', 'screenshots');
              if (screenshots && [1440, 390].includes(width)) {
                await mkdir(screenshots, { recursive: true });
                const height = await page.$eval('[data-css="app-content"]', (el) => el.scrollHeight);
                await page.setViewport({ width, height: Math.max(1100, height) });
                await page.evaluate(() => {
                  document.activeElement.blur();
                  document.querySelector('[data-css="app-content"]').scrollTop = 0;
                  document.querySelector('.splice-admin-list-table').scrollLeft = 0;
                });
                await page.screenshot({ path: join(screenshots, `${config.key}-${width}.png`), fullPage: true });
              }
            }
          },
        );
      }
      if (process.env.ADMIN_LIST_SCROLL_ONLY) {
        assert.deepEqual(errors, []);
        return;
      }
      await t.test('Dataset names match local records through native flat AdminJS serialization', async () => {
        const source = process.env.ADMIN_DATASET_LOCAL_SNAPSHOT;
        const local = source
          ? JSON.parse(await readFile(source, 'utf8'))
          : syntheticDatasetRows();
        const rows = storage.get(dataset_catalog),
          original = [...rows];
        try {
          rows.splice(0, rows.length, ...local);
          const response = await api.resourceAction(
            { params: { resourceId: 'dataset_catalog', action: 'list' }, query: { perPage: '100' }, method: 'get' },
            {},
          );
          assert.equal(response.meta.total, local.length);
          assert.deepEqual(
            response.records.map((record) => [record.params.title, record.params.dataset_name]),
            local.map((row) => [row.title, row.dataset_name ?? null]),
          );
          if (!source) {
            assert.equal(response.records[0].params.title, 'Synthetic Dataset 1');
            assert.equal(response.records[0].params.dataset_name, null);
          }
          if (source)
            await writeFile(join(tmpdir(), 'splice-dataset-adminjs-response.json'), JSON.stringify(response, null, 2));
          const rendered = [];
          for (let number = 1; number <= Math.ceil(local.length / 25); number++) {
            await page.goto(`${base}/admin/resources/dataset_catalog?page=${number}&perPage=25`, {
              waitUntil: 'networkidle0',
            });
            await ready();
            rendered.push(
              ...(await page.$$eval('tbody [data-property-name="title"] a', (nodes) =>
                nodes.map((node) => node.textContent),
              )),
            );
          }
          assert.deepEqual(
            rendered,
            local.map((row) => row.title?.trim() || row.dataset_name?.trim() || `Dataset #${row.id}`),
          );
          assert.ok(!rendered.includes('—'));
          const screenshots = process.env.ADMIN_DATASET_SCREENSHOT_DIR;
          for (const width of [1440, 390]) {
            await page.setViewport({ width, height: 1100 });
            await page.goto(`${base}/admin/resources/dataset_catalog`, { waitUntil: 'networkidle0' });
            await ready();
            assert.equal(
              await page.$eval('tbody [data-property-name="resource_url"] a', (el) => el.textContent.trim()),
              'View source',
            );
            assert.deepEqual(
              await page.$$eval('tbody [data-property-name="rights"]', (nodes) =>
                nodes.map((node) => node.querySelector('a')?.getAttribute('title') || node.textContent.trim()),
              ),
              local.slice(0, 25).map((row) => row.rights || '—'),
            );
            if (screenshots) {
              await mkdir(screenshots, { recursive: true });
              const height = await page.$eval('[data-css="app-content"]', (el) => el.scrollHeight);
              await page.setViewport({ width, height: Math.max(1100, height) });
              await page.screenshot({ path: join(screenshots, `dataset-local-${width}.png`), fullPage: true });
            }
          }
          await page.click('tbody [data-property-name="title"] a');
          await page.waitForSelector('[data-testid="property-show-title"]');
          assert.match(page.url(), new RegExp(`/records/${local[0].id}/show$`));
        } finally {
          rows.splice(0, rows.length, ...original);
        }
      });
      await t.test(
        'Dataset name precedence and missing-name fallback do not alter native record parameters',
        async () => {
          const rows = storage.get(dataset_catalog),
            original = [...rows];
          const cases = [
            { id: 8001, title: ' Canonical Dataset Title ', dataset_name: 'Secondary Dataset Name' },
            { id: 8002, title: ' ', dataset_name: ' Legacy Dataset Name ' },
            { id: 8003, title: null, dataset_name: null },
          ];
          try {
            rows.splice(0, rows.length, ...cases);
            await page.setViewport({ width: 1440, height: 1100 });
            await page.goto(`${base}/admin/resources/dataset_catalog`, { waitUntil: 'networkidle0' });
            await ready();
            assert.deepEqual(
              await page.$$eval('tbody [data-property-name="title"] a', (nodes) =>
                nodes.map((node) => node.textContent),
              ),
              ['Canonical Dataset Title', 'Legacy Dataset Name', 'Dataset #8003'],
            );
            await page.click('[data-id="8003"] [data-property-name="title"] a');
            await page.waitForSelector('[data-testid="property-show-title"]');
            assert.match(page.url(), /records\/8003\/show$/);
            assert.deepEqual(rows, cases);
          } finally {
            rows.splice(0, rows.length, ...original);
          }
        },
      );
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      if (server) await new Promise((done) => server.close(done));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
