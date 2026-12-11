import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import express from 'express';
import formidable from 'express-formidable';
import puppeteer from 'puppeteer';
import { DataSource } from 'typeorm';
import { contentPropertyGroups } from '../src/admin-panel/components/contentProperties.js';

const enabled = process.env.ADMIN_SHARED_TEST_MYSQL === 'disposable';
const artifacts = '/private/tmp/splice-admin-shared-review';
test(
  'Shared admin pages: disposable MySQL, native actions, responsive UI and exact deletion selections',
  { skip: !enabled, timeout: 300000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'splice-shared-pages-')));
    process.env.ADMIN_JS_TMP_DIR = directory;
    process.env.NODE_ENV = 'production';
    let browser, server, db;
    const evidence = { database: 'real disposable MySQL', checks: [] };
    try {
      const { default: AdminJS, ApiController, Router, ValidationError } = await import('adminjs');
      const { default: AdminJSExpress, buildAssets, buildRoutes } = await import('@adminjs/express');
      const { componentsBundler, generateUserComponentEntry } = await import('adminjs/bundler');
      const { AppDataSource } = await import('../src/db/data-source.ts');
      const { slc_item_catalog: content } = await import('../src/db/entities/SLCItemCatalog.ts');
      const { slc_tools_catalog: tools } = await import('../src/db/entities/SLCToolsCatalog.ts');
      const { dataset_catalog: datasets } = await import('../src/db/entities/DatasetCatalog.ts');
      const { SearchAlias: aliases } = await import('../src/db/entities/SearchAlias.ts');
      const { ValidationJob: jobs } = await import('../src/db/entities/ValidationJob.ts');
      const { ValidationJobConstraint: constraints } = await import('../src/db/entities/ValidationJobConstraint.ts');
      const { checkRole } = await import('../src/middleware/middleware.ts');
      await AppDataSource.buildMetadatas();
      AppDataSource.initialize = AppDataSource.createQueryRunner = () => assert.fail('Application database forbidden');
      const port = Number(process.env.ADMIN_SHARED_TEST_MYSQL_PORT);
      assert.ok(port > 1024 && port !== 3306 && port <= 65535);
      db = new DataSource({
        type: 'mysql',
        host: '127.0.0.1',
        port,
        username: 'root',
        password: 'content-review-only',
        database: 'content_review',
        entities: [content, tools, datasets, aliases, jobs, constraints],
        synchronize: true,
      });
      await db.initialize();
      const searchHost = new URL(process.env.ADMIN_SHARED_TEST_MEILI_HOST);
      assert.equal(searchHost.hostname, '127.0.0.1');
      assert.notEqual(searchHost.port, '7700');
      const { MeiliSearch } = await import('meilisearch');
      const search = new MeiliSearch({ host: searchHost.href, apiKey: 'admin-review-disposable-key' });
      const searchSnapshot = async () => ({
        documents: (await search.index('catalog').getDocuments({ limit: 1000 })).results,
        synonyms: await search.index('catalog').getSynonyms(),
      });
      const searchBefore = await searchSnapshot();
      for (const model of [content, tools, datasets, aliases, jobs, constraints]) model.useDataSource(db);
      AppDataSource.getRepository = (entity) => ({ metadata: AppDataSource.getMetadata(entity) });
      await db.getRepository(constraints).createQueryBuilder().delete().execute();
      await db.getRepository(jobs).createQueryBuilder().delete().execute();
      await db.getRepository(tools).createQueryBuilder().delete().execute();
      await db.getRepository(datasets).createQueryBuilder().delete().execute();
      await db.getRepository(aliases).createQueryBuilder().delete().execute();
      await db.getRepository(content).createQueryBuilder().delete().execute();
      await db.getRepository(content).save(
        {
          id: 41,
          catalog_type: 'SLCItemCatalog',
          persistentID: 'https://example.test/verified',
          title: 'Verified stored Content title',
        },
        { listeners: false },
      );
      await tools.save(
        tools.create({
          id: 51,
          catalog_type: 'SLCToolsCatalog',
          platform_name: 'Review Learning Tool',
          url: 'https://example.test/tool?full=true',
          description: 'Complete tool description\nSecond line',
          interface: 'LTI',
          license: 'https://example.test/license',
          contact_email: 'contact@example.test',
          lti_credentials: 'Stored credential text',
        }),
      );
      await datasets.save(
        datasets.create({
          id: 61,
          title: 'Review Research Dataset',
          dataset_name: 'Stored dataset name',
          description: 'Complete dataset description\nSecond line',
          contributors: '[{"displayName":"Ada","affiliation":"Research Lab"}]',
          keywords: '["one","two"]',
          data_formats: '["CSV","JSON"]',
          data_processing: 'Exact multi-line processing\nWith all details',
          rights: 'https://example.test/rights',
          resource_url: 'https://example.test/data',
          sample_demographics: 'Stored sample details',
          research_question: 'Stored research question',
        }),
      );
      await aliases.save(aliases.create({ id: 71, term: 'Review term', synonym: 'Review synonym' }));
      const jobId = (index) => `review-job-${String(index).padStart(2, '0')}`;
      const findingMessage = 'Complete original finding message. '.repeat(40);
      await jobs.save(
        Array.from({ length: 36 }, (_, index) =>
          jobs.create({
            id: jobId(index + 1),
            catalog_type: 'SLCItem',
            submitted_at: new Date(`2026-12-08T15:${String(index).padStart(2, '0')}:00Z`),
            status: index % 2 ? 'processing' : 'complete',
            total: 20,
            processed: 18,
            saved: 12,
            updated: 3,
          }),
        ),
      );
      await constraints.save(
        Array.from({ length: 36 }, (_, index) =>
          constraints.create({
            id: 801 + index,
            persistentID: index === 0 ? 'https://example.test/verified' : `https://example.test/original/${index}`,
            property: 'title',
            job_id: jobId(index + 1),
            constraints: {
              required: { severity: 'error', message: findingMessage },
              legacy: { severity: 'critical', message: 'Keep unknown severity' },
              notice: { severity: 'notice', message: 'Stored notice' },
            },
          }),
        ),
      );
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
      const api = new ApiController({ admin });
      const recordAction = (id, recordId, action, method = 'get', payload) =>
        api.recordAction({ params: { resourceId: id, recordId: String(recordId), action }, method, payload }, {});
      await t.test(
        'Phase 1: schema groups preserve every field; native handlers, catalog deletion safeguards and metadata',
        async () => {
          for (const id of ['slc_tools_catalog', 'dataset_catalog']) {
            const resource = admin.findResource(id),
              json = resource.decorate().toJSON();
            for (const action of ['show', 'new', 'edit', 'delete', 'bulkDelete'])
              assert.equal(resource.decorate().actions[action].action.handler, AdminJS.ACTIONS[action].handler);
            for (const action of ['delete', 'bulkDelete'])
              assert.equal(resource.decorate().actions[action].isAccessible({}), false);
            for (const where of ['showProperties', 'editProperties']) {
              const supplied = json[where].map((p) => p.propertyPath).sort();
              const grouped = contentPropertyGroups(json[where], id)
                .flatMap((g) => g.properties.map((p) => p.propertyPath))
                .sort();
              assert.deepEqual(grouped, supplied);
              assert.equal(new Set(grouped).size, supplied.length);
            }
            for (const property of json.editProperties) assert.equal(property.components?.edit, undefined);
          }
          assert.equal(
            admin.findResource('dataset_catalog').decorate().toJSON().properties.contributors.isArray,
            false,
          );
        },
      );
      const entry = join(directory, 'entry.js');
      await writeFile(entry, generateUserComponentEntry(admin, directory));
      componentsBundler.setInputOption('input', entry).setOutputOption('file', join(directory, 'bundle.js'));
      await componentsBundler.build();
      const app = express(),
        router = express.Router(),
        requests = [];
      let failPost = false;
      app.use((req, res, next) => {
        req.oidc = {
          isAuthenticated: () => req.get('x-fixture-role') !== 'anonymous',
          user: { 'https://roles': [req.get('x-fixture-role') || 'admin'] },
        };
        requests.push({ method: req.method, path: req.path, query: req.query });
        if (failPost && req.method === 'POST') {
          failPost = false;
          return res.status(503).json({ message: 'Injected unconfirmed response' });
        }
        next();
      });
      app.use(express.static(resolve('src/public')));
      app.use('/admin', checkRole('admin'));
      router.use(formidable());
      buildAssets({ admin, router, assets: Router.assets, routes: Router.routes });
      buildRoutes({ admin, router, routes: Router.routes });
      app.use('/admin', router);
      app.get('/review/:jobId', (req, res) => res.send(`Review submission ${req.params.jobId}`));
      server = await new Promise((done) => {
        const s = app.listen(0, '127.0.0.1', () => done(s));
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      browser = await puppeteer.launch({
        executablePath: process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        headless: true,
      });
      const page = await browser.newPage(),
        errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.emulateTimezone('America/New_York');
      await page.setRequestInterception(true);
      page.on('request', (request) => (request.url().startsWith(base) ? request.continue() : request.abort()));
      await mkdir(artifacts, { recursive: true });
      const open = async (path) => {
        await page.goto(base + path, { waitUntil: 'networkidle0' });
      };
      const fill = async (name, value) => {
        await page.locator(`[name="${name}"]`).fill(value);
        await page.focus('form input:not([name="is_active"])');
      };
      const ready = (id) => page.waitForSelector(`[data-css="${id}-list-table-wrapper"][aria-busy="false"]`);
      const expand = () =>
        page.$$eval('form details', (nodes) =>
          nodes.forEach((node) => {
            node.open = true;
          }),
        );
      const capture = async (name) => {
        const viewport = page.viewport();
        await page.$eval('[data-css="app-content"]', (node) => {
          node.scrollTop = 0;
        });
        const height = await page.$eval('[data-css="app-content"]', (node) => node.scrollHeight);
        await page.setViewport({
          width: viewport.width,
          height: Math.min(12000, Math.max(viewport.height, height + 110)),
        });
        await page.screenshot({ path: join(artifacts, name), fullPage: true });
        await page.setViewport(viewport);
      };
      await page.setViewport({ width: 1440, height: 1100 });
      await t.test(
        'Phase 1: desktop/mobile Tools and Dataset Show, Edit and Create; exact persistence, collapse, cancellation and errors',
        async () => {
          for (const [id, model, recordId, titleField, title] of [
            ['slc_tools_catalog', tools, 51, 'platform_name', 'Review Learning Tool'],
            ['dataset_catalog', datasets, 61, 'title', 'Review Research Dataset'],
          ]) {
            const path = `/admin/resources/${id}`;
            const fields = admin.findResource(id).decorate().toJSON().showProperties;
            for (const width of [1440, 390, 320]) {
              await page.setViewport({ width, height: 1000 });
              for (const [name, url] of [
                ['show', `${path}/records/${recordId}/show`],
                ['edit', `${path}/records/${recordId}/edit`],
                ['create', `${path}/actions/new`],
              ]) {
                await open(url);
                await page.waitForSelector(
                  name === 'show' ? '.splice-content-details-grid' : `form [name="${titleField}"]`,
                );
                if (name === 'show') {
                  assert.equal(await page.$eval('h1', (n) => n.textContent), title);
                  assert.equal(await page.$$eval('[data-property]', (n) => n.length), fields.length);
                  assert.equal(
                    await page.$eval('.splice-content-details-grid', (n) => n.dataset.layout),
                    width === 1440 ? 'columns' : 'single',
                  );
                }
                assert.equal(
                  await page.$eval('[data-css="app-content"]', (n) => n.scrollWidth > n.clientWidth),
                  false,
                  `${id} ${name} ${width}`,
                );
                if (width !== 320) await capture(`${id}-${name}-${width === 1440 ? 'desktop' : 'mobile'}.png`);
              }
            }
            await page.setViewport({ width: 1440, height: 1100 });
            await open(`${path}/records/${recordId}/edit?perPage=10&sortBy=id&direction=desc`);
            await expand();
            await fill('description', 'Unsaved description retained');
            await page.$eval('form details:nth-of-type(2)', (n) => {
              n.open = false;
            });
            assert.equal(await page.$eval('[name="description"]', (n) => n.value), 'Unsaved description retained');
            await page.click('.splice-admin-form-actions button[type="button"]');
            await ready(id);
            assert.notEqual((await model.findOneBy({ id: recordId })).description, 'Unsaved description retained');
            await open(`${path}/actions/new?perPage=10&sortBy=id&direction=desc`);
            await fill(titleField, `Created ${id}`);
            await expand();
            if (id === 'slc_tools_catalog') {
              await fill('catalog_type', 'SLCToolsCatalog');
              await fill('url', 'https://example.test/new-tool');
            }
            const exact = '[{"displayName":"Literal name","affiliation":"Lab, Group"}]';
            if (id === 'dataset_catalog') await fill('contributors', exact);
            await fill('description', 'Persisted long description\nSecond line');
            let before = requests.filter((r) => r.method === 'POST').length;
            await page.$eval('form.splice-admin-form-card', (n) => {
              n.requestSubmit();
              n.requestSubmit();
            });
            await ready(id);
            assert.equal(requests.filter((r) => r.method === 'POST').length - before, 1);
            const created = await model.findOneBy({ [titleField]: `Created ${id}` });
            assert.ok(created);
            if (id === 'dataset_catalog') assert.equal(created.contributors, exact);
            assert.equal(new URL(page.url()).searchParams.get('perPage'), '10');
            await open(`${path}/records/${created.id}/edit`);
            await fill(titleField, `Edited ${id}`);
            await page.click('button[type="submit"]');
            await ready(id);
            assert.equal((await model.findOneBy({ id: created.id }))[titleField], `Edited ${id}`);
            const resource = admin.findResource(id),
              originalUpdate = resource.update;
            resource.update = async () => {
              throw new ValidationError({ description: { type: 'fixture', message: 'Native field error' } });
            };
            try {
              await open(`${path}/records/${recordId}/edit`);
              await fill(titleField, 'Retained on error');
              await page.click('button[type="submit"]');
              await page.waitForFunction(() => document.querySelector('form details:nth-of-type(2)').open);
              assert.equal(await page.$eval(`[name="${titleField}"]`, (n) => n.value), 'Retained on error');
            } finally {
              resource.update = originalUpdate;
            }
            await open(`${path}/records/${recordId}/edit`);
            await fill(titleField, 'Retained uncertain save');
            failPost = true;
            before = requests.filter((r) => r.method === 'POST').length;
            await page.click('button[type="submit"]');
            await page.waitForSelector('[role="alert"]');
            assert.equal(await page.$eval('button[type="submit"]', (n) => n.disabled), true);
            assert.equal(await page.$eval(`[name="${titleField}"]`, (n) => n.value), 'Retained uncertain save');
            assert.equal(requests.filter((r) => r.method === 'POST').length - before, 1);
            evidence.checks.push(`${id}: native browser CRUD, cancellation, structured TEXT, error preservation`);
          }
          await db.destroy();
          await db.initialize();
          for (const model of [content, tools, datasets, aliases, jobs, constraints]) model.useDataSource(db);
          assert.ok(await tools.findOneBy({ platform_name: 'Edited slc_tools_catalog' }));
          assert.ok(await datasets.findOneBy({ title: 'Edited dataset_catalog' }));
          evidence.mysqlReconnected = true;
        },
      );
      await t.test('Phase 2: real Search Alias persistence, default status and shared simple layout', async () => {
        for (const width of [1440, 390]) {
          await page.setViewport({ width, height: 1000 });
          for (const [name, path] of [
            ['show', '/records/71/show'],
            ['edit', '/records/71/edit'],
            ['create', '/actions/new'],
          ]) {
            await open('/admin/resources/SearchAlias' + path);
            await page.waitForSelector(name === 'show' ? '.splice-admin-details-card' : 'form input[name="term"]');
            assert.equal(await page.$('form details'), null);
            assert.equal(await page.$eval('[data-css="app-content"]', (n) => n.scrollWidth > n.clientWidth), false);
            await capture(`SearchAlias-${name}-${width === 1440 ? 'desktop' : 'mobile'}.png`);
          }
        }
        await open('/admin/resources/SearchAlias/actions/new');
        await fill('term', 'Exact created term');
        await fill('synonym', 'One, two; three — unchanged');
        await page.click('button[type="submit"]');
        await ready('SearchAlias');
        const created = await aliases.findOneBy({ term: 'Exact created term' });
        assert.equal(created.is_active, 1);
        assert.equal(created.synonym, 'One, two; three — unchanged');
        await open(`/admin/resources/SearchAlias/records/${created.id}/edit`);
        await fill('synonym', 'Updated literal synonym');
        await page.click('button[type="submit"]');
        await ready('SearchAlias');
        assert.equal((await aliases.findOneBy({ id: created.id })).synonym, 'Updated literal synonym');
        evidence.checks.push('Search Alias: real Create/Edit persistence and native default status');
      });
      await t.test(
        'Phase 3: read-only validation Shows retain full findings, IDs, title lookup and navigation',
        async () => {
          for (const [id, recordId] of [
            ['ValidationJob', jobId(1)],
            ['ValidationJobConstraint', 801],
          ]) {
            const resource = admin.findResource(id);
            for (const action of ['new', 'edit'])
              assert.equal(resource.decorate().actions[action].isAccessible({}), false);
            for (const action of ['show', 'delete', 'bulkDelete'])
              assert.equal(resource.decorate().actions[action].action.handler, AdminJS.ACTIONS[action].handler);
            for (const width of [1440, 390, 320]) {
              await page.setViewport({ width, height: 1100 });
              await open(`/admin/resources/${id}/records/${recordId}/show`);
              await page.waitForSelector('.splice-content-details-grid');
              assert.equal(await page.$('[data-testid="action-edit"]'), null);
              assert.equal(await page.$eval('[data-css="app-content"]', (n) => n.scrollWidth > n.clientWidth), false);
              if (id === 'ValidationJob') {
                assert.ok(
                  (await page.$eval('[data-property="status"]', (n) => n.textContent)).includes(
                    'does not mean validation succeeded',
                  ),
                );
                assert.equal(
                  await page.$eval('.splice-admin-record-links a', (n) => n.getAttribute('href')),
                  `/admin/resources/ValidationJobConstraint?filters.job_id=${jobId(1)}`,
                );
              } else {
                assert.ok(
                  (
                    await page.$$eval('.splice-admin-finding-message', (nodes) => nodes.map((n) => n.textContent))
                  ).includes(findingMessage),
                );
                assert.equal(await page.$$eval('.splice-admin-constraint-findings li', (n) => n.length), 3);
                assert.equal(await page.$('.splice-admin-finding-preview'), null);
                assert.ok(
                  (await page.$eval('[data-property="persistentID"]', (n) => n.textContent)).includes(
                    'Verified stored Content title',
                  ),
                );
                assert.equal(
                  await page.$eval('[data-property="persistentID"] .splice-content-url a', (n) =>
                    n.getAttribute('href'),
                  ),
                  'https://example.test/verified',
                );
                assert.equal(
                  await page.$eval('[data-property="job_id"] a', (n) => n.getAttribute('href')),
                  `/admin/resources/ValidationJob/records/${jobId(1)}/show`,
                );
              }
              if (width !== 320) await capture(`${id}-show-${width === 1440 ? 'desktop' : 'mobile'}.png`);
            }
            if (id === 'ValidationJob') {
              await open(`/admin/resources/${id}/records/${recordId}/show`);
              await Promise.all([
                page.waitForNavigation({ waitUntil: 'networkidle0' }),
                page.click('.splice-admin-record-links a[href^="/review/"]'),
              ]);
              assert.equal(new URL(page.url()).pathname, `/review/${recordId}`);
              assert.ok(
                (await page.$eval('body', (node) => node.textContent)).includes(`Review submission ${recordId}`),
              );
            }
            for (const role of ['anonymous', 'contributor']) {
              const response = await fetch(`${base}/admin/api/resources/${id}/records/${recordId}/delete`, {
                method: 'POST',
                headers: { 'x-fixture-role': role },
              });
              assert.equal(response.status, role === 'anonymous' ? 401 : 403);
            }
            const denied = await recordAction(id, recordId, 'edit', 'post', { status: 'failed' });
            assert.equal(denied.notice.type, 'error');
          }
          const stored = await constraints.findOneByOrFail({ id: 801 });
          assert.equal(stored.constraints.required.message, findingMessage);
          assert.equal(stored.constraints.legacy.severity, 'critical');
          evidence.checks.push(
            'Validation Show: real stored JSON, complete messages/severities, verified title, original ID and read-only authorization',
          );
        },
      );
      const modalReady = () => page.waitForSelector('dialog[open] .splice-admin-delete-confirm:not(:disabled)');
      const modalClosed = () => page.waitForFunction(() => !document.querySelector('dialog[open]'));
      const openDelete = async (id, recordId) => {
        await open(`/admin/resources/${id}/records/${recordId}/show`);
        await page.click('[data-testid="action-delete"]');
        await modalReady();
      };
      const postCount = () => requests.filter((r) => r.method === 'POST').length;
      await t.test(
        'Phase 4: centered individual modals, meaningful previews, keyboard cancellation and real cascades',
        async () => {
          for (const [id, recordId, expected] of [
            ['ValidationJob', jobId(2), jobId(2)],
            ['ValidationJobConstraint', 801, 'Verified stored Content title'],
          ]) {
            await page.setViewport({ width: 1440, height: 1100 });
            await openDelete(id, recordId);
            assert.ok((await page.$eval('dialog', (n) => n.textContent)).includes(expected));
            if (id === 'ValidationJob')
              assert.ok(
                (await page.$eval('dialog', (n) => n.textContent)).includes('associated Validation Constraints'),
              );
            const before = postCount();
            assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Cancel');
            await page.keyboard.down('Shift');
            await page.keyboard.press('Tab');
            await page.keyboard.up('Shift');
            assert.equal(await page.evaluate(() => !!document.activeElement.closest('dialog')), true);
            for (const width of [1440, 390, 320]) {
              await page.setViewport({ width, height: 900 });
              const bounds = await page.$eval('dialog', (n) => {
                const r = n.getBoundingClientRect();
                return { left: r.left, right: r.right, bottom: r.bottom };
              });
              assert.ok(bounds.left >= 0 && bounds.right <= width && bounds.bottom <= 900);
              if (width !== 320)
                await page.screenshot({
                  path: join(artifacts, `${id}-delete-${width === 1440 ? 'desktop' : 'mobile'}.png`),
                  fullPage: true,
                });
            }
            await page.keyboard.press('Escape');
            await modalClosed();
            assert.equal(postCount(), before);
            assert.equal(await page.evaluate(() => document.activeElement.dataset.testid), 'action-delete');
          }
          await openDelete('ValidationJob', jobId(2));
          let before = postCount();
          await page.$eval('dialog .splice-admin-delete-confirm', (n) => {
            n.click();
            n.click();
          });
          await modalClosed();
          await ready('ValidationJob');
          assert.equal(postCount() - before, 1);
          assert.equal(await jobs.findOneBy({ id: jobId(2) }), null);
          assert.equal(await constraints.findOneBy({ id: 802 }), null, 'Real MySQL foreign-key cascade');
          await openDelete('ValidationJobConstraint', 801);
          await page.click('dialog .splice-admin-delete-confirm');
          await modalClosed();
          await ready('ValidationJobConstraint');
          assert.equal(await constraints.findOneBy({ id: 801 }), null);
          assert.ok(await jobs.findOneBy({ id: jobId(1) }), 'Deleting a constraint retains its job');
          evidence.checks.push(
            'Native individual deletion: one POST, cancellation, focus, meaningful details and actual MySQL ON DELETE CASCADE',
          );
        },
      );
      await t.test(
        'Phase 4: exact visible-page bulk IDs, scrollable previews, cancellation and database cascade',
        async () => {
          for (const [id, model] of [
            ['ValidationJob', jobs],
            ['ValidationJobConstraint', constraints],
          ]) {
            await page.setViewport({ width: 1440, height: 1000 });
            const query = '?page=2&perPage=10&sortBy=id&direction=asc';
            await open(`/admin/resources/${id}${query}`);
            await ready(id);
            const selected = await page.$$eval('.splice-admin-list-table tbody [data-id]', (nodes) =>
              nodes.map((n) => n.dataset.id),
            );
            const totalBefore = await model.count();
            assert.equal(selected.length, 10);
            assert.ok(totalBefore > selected.length);
            await page.click('thead input[type="checkbox"]');
            assert.equal(await page.$eval('caption button', (n) => n.textContent.trim()), 'Delete Selected');
            await page.click('caption [data-testid="action-bulkDelete"]');
            await modalReady();
            assert.equal(await page.$$eval('dialog tbody tr', (n) => n.length), selected.length);
            assert.ok((await page.$eval('dialog h2', (n) => n.textContent)).includes('10'));
            assert.equal(await page.$('[data-css*="bulkDelete-drawer"]'), null);
            assert.equal(
              await page.$eval('.splice-admin-confirm-preview', (n) => n.scrollHeight > n.clientHeight),
              true,
            );
            if (id === 'ValidationJob')
              assert.ok(
                (await page.$eval('dialog', (n) => n.textContent)).includes('associated Validation Constraints'),
              );
            for (const width of [1440, 390, 320]) {
              await page.setViewport({ width, height: 900 });
              assert.equal(await page.$eval('dialog', (n) => n.scrollWidth > n.clientWidth), false);
              if (width !== 320)
                await page.screenshot({
                  path: join(artifacts, `${id}-bulk-delete-${width === 1440 ? 'desktop' : 'mobile'}.png`),
                  fullPage: true,
                });
            }
            const before = postCount();
            await page.locator('dialog footer button::-p-text(Cancel)').click();
            await modalClosed();
            assert.equal(postCount(), before);
            assert.equal(await model.count(), totalBefore);
            assert.equal(await page.$$eval('.splice-admin-list-table tbody input:checked', (n) => n.length), 10);
            await page.click('caption [data-testid="action-bulkDelete"]');
            await modalReady();
            await page.$eval('dialog .splice-admin-delete-confirm', (n) => {
              n.click();
              n.click();
            });
            await modalClosed();
            await ready(id);
            const posts = requests.filter((r) => r.method === 'POST');
            assert.equal(posts.length - before, 1);
            assert.deepEqual(String(posts.at(-1).query.recordIds).split(','), selected);
            assert.equal(await model.count(), totalBefore - selected.length);
            assert.equal(new URL(page.url()).searchParams.get('perPage'), '10');
            assert.equal(new URL(page.url()).searchParams.get('sortBy'), 'id');
            for (const deleted of selected) {
              assert.equal(await model.findOneBy({ id: id === 'ValidationJob' ? deleted : Number(deleted) }), null);
              if (id === 'ValidationJob') assert.equal(await constraints.countBy({ job_id: deleted }), 0);
            }
          }
          evidence.checks.push(
            'Bulk native deletion: exact 10 selected IDs from page 2, no whole-database interpretation, no duplicate POST, cancellation and real cascade',
          );
        },
      );
      await t.test(
        'Phase 4: partial database failure and unconfirmed requests report outcomes without retry',
        async () => {
          for (const [id, model] of [
            ['ValidationJob', jobs],
            ['ValidationJobConstraint', constraints],
          ]) {
            await page.setViewport({ width: 1440, height: 1000 });
            await open(`/admin/resources/${id}?perPage=10&sortBy=id&direction=asc`);
            await ready(id);
            const selected = await page.$$eval('.splice-admin-list-table tbody [data-id]', (n) =>
              n.slice(0, 2).map((n) => n.dataset.id),
            );
            assert.equal(selected.length, 2);
            for (const selectedId of selected) await page.click(`[data-id="${selectedId}"] input[type="checkbox"]`);
            await page.click('caption [data-testid="action-bulkDelete"]');
            await modalReady();
            const resource = admin.findResource(id),
              originalDelete = resource.delete;
            let firstFinished;
            const firstDone = new Promise((resolve) => {
              firstFinished = resolve;
            });
            resource.delete = async function (recordId, ...args) {
              if (String(recordId) === selected[1]) {
                await firstDone;
                throw new Error('Injected single-record rejection');
              }
              const result = await originalDelete.call(this, recordId, ...args);
              firstFinished();
              return result;
            };
            try {
              const before = postCount();
              await page.click('dialog .splice-admin-delete-confirm');
              await page.waitForFunction(() =>
                document.querySelector('dialog')?.textContent.includes('will not be retried'),
              );
              const text = await page.$eval('dialog', (n) => n.textContent);
              assert.ok(text.includes(`absent IDs: ${selected[0]}`));
              assert.ok(text.includes(`still present IDs: ${selected[1]}`));
              assert.equal(postCount() - before, 1);
              assert.equal(await page.$eval('dialog .splice-admin-delete-confirm', (n) => n.disabled), true);
              assert.equal(
                await model.findOneBy({ id: id === 'ValidationJob' ? selected[0] : Number(selected[0]) }),
                null,
              );
              assert.ok(await model.findOneBy({ id: id === 'ValidationJob' ? selected[1] : Number(selected[1]) }));
            } finally {
              resource.delete = originalDelete;
            }
            await page.locator('dialog footer button::-p-text(Close and refresh)').click();
            await modalClosed();
            await openDelete(id, selected[1]);
            failPost = true;
            const before = postCount();
            await page.click('dialog .splice-admin-delete-confirm');
            await page.waitForFunction(() =>
              document.querySelector('dialog')?.textContent.includes('will not be retried'),
            );
            assert.equal(postCount() - before, 1);
            assert.ok((await page.$eval('dialog', (n) => n.textContent)).includes(`still present IDs: ${selected[1]}`));
            await page.locator('dialog footer button::-p-text(Close and refresh)').click();
            await modalClosed();
          }
          evidence.checks.push(
            'Injected partial handler failure with real MySQL removals and injected transport failure: per-ID outcomes, locked confirmation, no retry',
          );
        },
      );
      await t.test(
        'Phase 5: changed native permissions block previews and writes; failed refresh retains confirmed success',
        async () => {
          for (const [id, model] of [
            ['ValidationJob', jobs],
            ['ValidationJobConstraint', constraints],
            ['SearchAlias', aliases],
          ]) {
            const resource = admin.findResource(id),
              action = resource.decorate().actions.delete.action;
            const row = (await model.find())[0],
              recordId = String(row.id);
            await page.setViewport({ width: 1440, height: 1000 });
            await open(`/admin/resources/${id}/records/${recordId}/show`);
            const access = action.isAccessible;
            try {
              action.isAccessible = false;
              const before = postCount();
              await page.click('[data-testid="action-delete"]');
              await page.waitForSelector('dialog[open] [role="alert"]');
              assert.equal(await page.$eval('dialog .splice-admin-delete-confirm', (n) => n.disabled), true);
              assert.equal(postCount(), before);
              assert.ok(await model.findOneBy({ id: row.id }));
              await page.keyboard.press('Escape');
              await modalClosed();
            } finally {
              action.isAccessible = access;
            }
            await openDelete(id, recordId);
            try {
              action.isAccessible = false;
              const before = postCount();
              await page.click('dialog .splice-admin-delete-confirm');
              await page.waitForFunction(() =>
                document.querySelector('dialog')?.textContent.includes('will not be retried'),
              );
              assert.ok((await page.$eval('dialog', (n) => n.textContent)).includes(`unverified IDs: ${recordId}`));
              assert.equal(postCount() - before, 1);
              assert.ok(await model.findOneBy({ id: row.id }));
            } finally {
              action.isAccessible = access;
            }
            await page.locator('dialog footer button::-p-text(Close and refresh)').click();
            await modalClosed();
            await open(`/admin/resources/${id}?perPage=10&sortBy=id&direction=asc`);
            await ready(id);
            await page.click(`[data-id="${recordId}"] summary`);
            await page.click(`[data-id="${recordId}"] [data-testid="action-delete"]`);
            await modalReady();
            const originalFind = resource.find;
            resource.find = async () => {
              throw new Error('Injected post-delete list read failure');
            };
            try {
              const before = postCount();
              await page.click('dialog .splice-admin-delete-confirm');
              await page.waitForFunction(() =>
                document.querySelector('dialog')?.textContent.includes('The list refresh failed'),
              );
              const text = await page.$eval('dialog', (n) => n.textContent);
              assert.ok(text.includes('deleted.'));
              assert.ok(!text.includes('Deletion was not fully confirmed'));
              assert.equal(postCount() - before, 1);
              assert.equal(await model.findOneBy({ id: row.id }), null);
              assert.equal(await page.$eval('dialog .splice-admin-delete-confirm', (n) => n.disabled), true);
            } finally {
              resource.find = originalFind;
            }
            await page.locator('dialog footer button::-p-text(Close and refresh)').click();
            await modalClosed();
            await ready(id);
          }
          evidence.checks.push(
            'All shared native deletion resources: changed permissions, unverified authorization outcomes, failed list refresh preserves confirmed deletion without mutation retry',
          );
        },
      );
      assert.deepEqual(
        await searchSnapshot(),
        searchBefore,
        'Native Tools/Dataset/Alias mutations retain existing behavior: no implicit search or synonym synchronization',
      );
      evidence.checks.push(
        'Real disposable Meilisearch documents and synonyms unchanged by native Tools/Dataset/Alias and validation actions',
      );
      assert.deepEqual(errors, []);
      await writeFile(join(artifacts, 'integration-evidence.json'), JSON.stringify(evidence, null, 2));
    } finally {
      await browser?.close();
      server?.closeAllConnections();
      if (server) await new Promise((done) => server.close(done));
      if (db?.isInitialized) await db.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
