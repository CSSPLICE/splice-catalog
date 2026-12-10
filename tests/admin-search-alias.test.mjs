import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import formidable from 'express-formidable';
import puppeteer from 'puppeteer';
import { aliasStatus, aliasText, isSearchAliasList } from '../src/admin-panel/components/searchAliases.js';
import { checkActionMenu } from './helpers/admin-action-menu.mjs';

const artifacts = '/private/tmp/splice-search-alias';
const listPath = '/admin/resources/SearchAlias';

test('Search Alias status presentation uses only numeric stored 0/1, preserves unexpected values and explicit opt-in', () => {
  assert.deepEqual(aliasStatus(1), { label: 'Active', tone: 'active' });
  assert.deepEqual(aliasStatus(0), { label: 'Inactive', tone: 'inactive' });
  for (const value of [null, undefined]) assert.equal(aliasStatus(value).label, 'Not recorded');
  for (const value of ['1', '0', '', true, false, 2, -1, {}, []])
    assert.deepEqual(aliasStatus(value), { label: 'Unknown', tone: 'unknown' });
  assert.equal(aliasText(0), '0');
  assert.equal(aliasText(null), '—');
  assert.equal(aliasText('<script>literal</script>'), '<script>literal</script>');
  assert.equal(
    isSearchAliasList({ id: 'SearchAlias', listProperties: [{ custom: { spliceSearchAliases: true } }] }),
    true,
  );
  assert.equal(
    isSearchAliasList({ id: 'OntologyAliases', listProperties: [{ custom: { spliceSearchAliases: true } }] }),
    false,
  );
});

test(
  'Search Alias native CRUD, metadata, server pagination, shared menus and responsive presentation',
  { timeout: 240000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'splice-search-alias-')));
    process.env.ADMIN_JS_TMP_DIR = directory;
    process.env.NODE_ENV = 'production';
    let server, browser, releaseRead;
    try {
      const { default: AdminJS, ApiController, Router } = await import('adminjs');
      const { default: AdminJSExpress, buildAssets, buildRoutes } = await import('@adminjs/express');
      const { componentsBundler, generateUserComponentEntry } = await import('adminjs/bundler');
      const { AppDataSource } = await import('../src/db/data-source.ts');
      const { SearchAlias } = await import('../src/db/entities/SearchAlias.ts');
      const { checkRole } = await import('../src/middleware/middleware.ts');
      const { meilisearchService } = await import('../src/services/MeilisearchService.ts');
      await AppDataSource.buildMetadatas();
      AppDataSource.initialize = async () => assert.fail('Real database initialization forbidden');
      AppDataSource.createQueryRunner = () => assert.fail('Real database query forbidden');
      AppDataSource.getRepository = (model) => ({ metadata: AppDataSource.getMetadata(model) });
      meilisearchService.syncSynonyms = async () => assert.fail('Presentation must not sync synonyms');
      const examples = [
        ['BST', 'Binary Search Tree'],
        ['Binary Search Tree', 'BST'],
        ['ADT', 'Abstract Data Type'],
        ['Abstract Data Type', 'ADT'],
      ];
      const rows = [],
        queries = [],
        requests = [],
        writes = [];
      let nextId = 1000,
        listDelay = 0,
        holdNext = false,
        rejectNextPost = false;
      const reset = (count = 67) => {
        rows.splice(
          0,
          rows.length,
          ...Array.from({ length: count }, (_, index) => ({
            id: 101 + index,
            term: examples[index]?.[0] || `Alias term ${index + 1}`,
            synonym: examples[index]?.[1] || `Stored synonym ${index + 1}`,
            is_active: index % 3 === 1 ? 0 : 1,
            created_at: new Date('2026-11-23T19:42:00-05:00'),
            updated_at: new Date('2026-11-23T19:42:00-05:00'),
          })),
        );
        writes.length = 0;
      };
      reset();
      const matches = (where = {}) =>
        rows.filter((row) =>
          Object.entries(where).every(([key, value]) => {
            if (value?.type === 'like') return String(row[key]).includes(value.value.slice(1, -1));
            if (value?.type === 'in') return value.value.some((item) => String(item) === String(row[key]));
            return String(row[key]) === String(value);
          }),
        );
      SearchAlias.find = async (options = {}) => {
        queries.push(options);
        const [key, direction] = Object.entries(options.order || { id: 'ASC' })[0];
        const result = matches(options.where)
          .sort(
            (a, b) =>
              String(a[key]).localeCompare(String(b[key]), undefined, { numeric: true }) *
              (direction === 'DESC' ? -1 : 1),
          )
          .slice(options.skip || 0, (options.skip || 0) + (options.take || rows.length))
          .map((row) => Object.assign(new SearchAlias(), row));
        if (holdNext) {
          holdNext = false;
          await new Promise((done) => (releaseRead = done));
        }
        if (listDelay) await new Promise((done) => setTimeout(done, listDelay));
        return result;
      };
      SearchAlias.count = async (options = {}) => matches(options.where).length;
      SearchAlias.findOneBy = async (where) => {
        const row = matches(where)[0];
        return row ? Object.assign(new SearchAlias(), row) : null;
      };
      SearchAlias.findBy = async (where) => matches(where).map((row) => Object.assign(new SearchAlias(), row));
      SearchAlias.create = (values) => Object.assign(new SearchAlias(), values);
      SearchAlias.prototype.save = async function () {
        if (!this.term || this.term.length > 255) {
          const error = new Error('Term must contain 1–255 characters');
          error.name = 'QueryFailedError';
          error.column = 'term';
          throw error;
        }
        if (this.is_active === undefined) this.is_active = 1;
        const existing = rows.findIndex((row) => row.id === this.id);
        if (existing < 0) {
          this.id = nextId++;
          this.created_at = new Date('2026-12-08T15:00:00Z');
        }
        this.updated_at = new Date('2026-12-08T15:01:00Z');
        const value = { ...this };
        if (existing < 0) rows.push(value);
        else rows[existing] = value;
        writes.push({ action: existing < 0 ? 'new' : 'edit', value: structuredClone(value) });
        return this;
      };
      SearchAlias.prototype.remove = async function () {
        const index = rows.findIndex((row) => row.id === this.id);
        assert.ok(index >= 0);
        rows.splice(index, 1);
        writes.push({ action: 'delete', id: this.id });
        return this;
      };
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
      const resource = admin.findResource('SearchAlias'),
        api = new ApiController({ admin });
      await t.test(
        'resource retains native handlers, permissions, property types and metadata with scoped presentation',
        async () => {
          assert.deepEqual(
            resource
              .decorate()
              .getListProperties()
              .map((property) => property.name()),
            ['id', 'term', 'synonym', 'is_active', 'created_at', 'updated_at'],
          );
          assert.equal(resource.decorate().actions.list.action.component, 'SpliceResourceList');
          for (const action of ['list', 'show', 'edit', 'new', 'delete', 'bulkDelete']) {
            const decorated = resource.decorate().actions[action];
            assert.equal(decorated.action.handler, AdminJS.ACTIONS[action].handler);
            assert.equal(decorated.isAccessible({}), true);
            assert.equal(decorated.isVisible({}), true);
          }
          assert.equal(resource.decorate().actions.show.action.component, 'SpliceAliasShow');
          for (const action of ['edit', 'new'])
            assert.equal(resource.decorate().actions[action].action.component, 'SpliceAliasForm');
          assert.equal(resource.decorate().actions.delete.action.component, false);
          assert.deepEqual(
            resource
              .decorate()
              .toJSON()
              .editProperties.map((p) => p.name),
            ['term', 'synonym', 'is_active'],
          );
          for (const property of resource.properties()) {
            assert.equal(
              resource.decorate().getPropertyByKey(property.name()).toJSON('show').components?.show,
              undefined,
            );
            assert.equal(
              resource.decorate().getPropertyByKey(property.name()).toJSON('edit').components?.edit,
              undefined,
            );
          }
          for (const id of ['OntologyClasses', 'OntologyRelations', 'OntologyAliases', 'ItemClassification'])
            assert.equal(admin.findResource(id).decorate().actions.list.action.component, undefined);
          const listed = await api.resourceAction(
            { params: { resourceId: 'SearchAlias', action: 'list' }, method: 'get', query: {} },
            {},
          );
          assert.equal(listed.meta.perPage, 25);
          assert.equal(listed.meta.total, 67);
          assert.equal(listed.records[0].id, 101);
          assert.equal(listed.records[0].params.is_active, 1);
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
        requests.push({ method: req.method, path: req.path, query: req.query });
        if (req.method === 'POST' && rejectNextPost) {
          rejectNextPost = false;
          return res.status(503).json({ message: 'Disposable unavailable response' });
        }
        next();
      });
      app.use(express.static(resolve('src/public')));
      app.use('/admin', checkRole('admin'));
      router.use(formidable());
      buildAssets({ admin, router, assets: Router.assets, routes: Router.routes });
      buildRoutes({ admin, router, routes: Router.routes });
      app.use('/admin', router);
      app.use((error, req, res, next) => res.status(500).json({ message: 'Fixture error' }));
      server = await new Promise((done) => {
        const listener = app.listen(0, '127.0.0.1', () => done(listener));
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      await t.test(
        'existing administrator authorization denies UI, reads and mutations before model access',
        async () => {
          const before = queries.length;
          for (const role of ['anonymous', 'contributor'])
            for (const [path, method] of [
              [listPath, 'GET'],
              ['/admin/api/resources/SearchAlias/actions/list', 'GET'],
              ['/admin/api/resources/SearchAlias/records/101/delete', 'POST'],
              ['/admin/api/resources/SearchAlias/actions/new', 'POST'],
            ]) {
              const response = await fetch(base + path, { method, headers: { 'x-fixture-role': role } });
              assert.equal(response.status, role === 'anonymous' ? 401 : 403);
            }
          assert.equal(queries.length, before);
          assert.deepEqual(writes, []);
        },
      );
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
      const ready = () => page.waitForSelector('[data-css="SearchAlias-list-table-wrapper"][aria-busy="false"]');
      const open = async (query = '') => {
        await page.goto(base + listPath + query, { waitUntil: 'networkidle0' });
        await ready();
      };
      const clickText = (selector, text) => page.locator(`${selector}::-p-text(${text})`).click();
      const ids = () => page.$$eval('tbody [data-id]', (nodes) => nodes.map((node) => node.dataset.id));
      await page.setViewport({ width: 1440, height: 1100 });
      await mkdir(artifacts, { recursive: true });
      await t.test(
        'exact columns, status values/colors, safe text and shared local timestamps preserve underlying values',
        async () => {
          reset(8);
          rows[0].synonym = '<script>window.aliasInjected=true</script> ' + 'A complete stored synonym; '.repeat(7);
          rows[2].is_active = null;
          rows[3].is_active = 2;
          rows[4].is_active = '1';
          rows[5].created_at = null;
          rows[6].updated_at = 'not a timestamp';
          await open();
          assert.equal(await page.$eval('h1', (node) => node.textContent), 'Search Alias');
          assert.equal(
            await page.$eval('.splice-admin-list-heading p', (node) => node.textContent),
            'Manage alternative search terms and their associated synonyms.',
          );
          assert.deepEqual(
            await page.$$eval('thead th:not(:first-child)', (nodes) => nodes.map((node) => node.textContent.trim())),
            ['#', 'ID', 'Term', 'Synonym', 'Status', 'Created At', 'Updated At', 'Action'],
          );
          assert.equal(
            await page.$eval('[data-id="101"] [data-property-name="term"] a', (node) => node.getAttribute('href')),
            `${listPath}/records/101/show?perPage=25`,
          );
          assert.equal(
            await page.$eval('[data-id="101"] [data-property-name="synonym"] span', (node) => node.title),
            rows[0].synonym,
          );
          assert.equal(await page.evaluate(() => window.aliasInjected), undefined);
          for (const [id, label] of [
            [101, 'Active'],
            [102, 'Inactive'],
            [103, 'Not recorded'],
            [104, 'Unknown'],
            [105, 'Unknown'],
          ])
            assert.equal(
              await page.$eval(`[data-id="${id}"] .splice-admin-alias-status`, (node) => node.textContent),
              label,
            );
          assert.equal(
            await page.$eval('.splice-admin-alias-status-active', (node) => getComputedStyle(node).color),
            'rgb(26, 127, 69)',
          );
          assert.equal(
            await page.$eval('.splice-admin-alias-status-inactive', (node) => getComputedStyle(node).color),
            'rgb(83, 96, 113)',
          );
          assert.deepEqual(
            await page.$$eval('[data-id="101"] [data-property-name="created_at"] time span', (nodes) =>
              nodes.map((node) => node.textContent),
            ),
            ['Nov 23, 2026', '19:42'],
          );
          assert.equal(
            await page.$eval('[data-id="106"] [data-property-name="created_at"]', (node) => node.textContent),
            '—',
          );
          assert.equal(
            await page.$eval('[data-id="107"] [data-property-name="updated_at"]', (node) => node.textContent),
            'not a timestamp',
          );
          assert.match(
            await page.$eval('.splice-admin-job-complete-note', (node) => node.textContent),
            /does not confirm Meilisearch synchronization/,
          );
          assert.equal(await page.$('[data-testid="catalog-record-delete"]'), null);
          await page.screenshot({ path: join(artifacts, 'search-alias-statuses-1440.png'), fullPage: true });
          await page.click('[data-id="101"] [data-property-name="term"] a');
          await page.waitForSelector('[data-testid="property-show-synonym"]');
          assert.ok(
            (await page.$eval('[data-testid="property-show-synonym"]', (node) => node.textContent)).includes(
              rows[0].synonym,
            ),
          );
          await open();
          await page.click('[data-id="101"] summary');
          await page.click('[data-id="101"] [data-testid="action-edit"]');
          await page.waitForSelector('input[name="synonym"]');
          assert.equal(await page.$eval('input[name="synonym"]', (node) => node.value), rows[0].synonym);
        },
      );
      await t.test('native action accessibility still gates term links, menus, selection and Create New', async () => {
        reset(4);
        const names = ['show', 'edit', 'delete', 'bulkDelete', 'new'];
        const actions = resource.decorate().actions;
        const originals = names.map((name) => actions[name].action.isAccessible);
        try {
          names.forEach((name) => (actions[name].action.isAccessible = false));
          await open();
          assert.equal(await page.$('tbody [data-property-name="term"] a'), null);
          assert.equal(await page.$('tbody summary'), null);
          assert.equal(await page.$('input[type="checkbox"]'), null);
          assert.equal(await page.$('.splice-admin-list-actions [data-testid="action-new"]'), null);
          assert.equal(writes.length, 0);
        } finally {
          names.forEach((name, index) => (actions[name].action.isAccessible = originals[index]));
        }
      });
      await t.test(
        'native Create New and Edit submit original synonym strings without synchronization or custom APIs',
        async () => {
          reset(4);
          await open();
          await page.click('.splice-admin-list-actions [data-testid="action-new"]');
          await page.waitForSelector('[data-css="SearchAlias-new-form"] input[name="term"]');
          await page.type('input[name="term"]', 'Literal term');
          await page.type('input[name="synonym"]', 'One, two; three — unchanged');
          await page.type('input[name="is_active"]', '1');
          await page.click('[data-css="SearchAlias-new-drawer-submit"]');
          await ready();
          const created = rows.find((row) => row.term === 'Literal term');
          assert.ok(created);
          assert.equal(created.synonym, 'One, two; three — unchanged');
          assert.equal(created.is_active, 1);
          await page.click(`[data-id="${created.id}"] summary`);
          await page.click(`[data-id="${created.id}"] [data-testid="action-edit"]`);
          await page.waitForSelector('input[name="synonym"]');
          await page.locator('input[name="synonym"]').fill('Full updated synonym, still a string');
          await page.locator('input[name="is_active"]').fill('0');
          await page.click('[data-css="SearchAlias-edit-drawer-submit"]');
          await ready();
          const edited = rows.find((row) => row.id === created.id);
          assert.equal(edited.synonym, 'Full updated synonym, still a string');
          assert.equal(edited.is_active, 0);
          assert.equal(
            await page.$eval(`[data-id="${created.id}"] .splice-admin-alias-status`, (node) => node.textContent),
            'Inactive',
          );
          assert.deepEqual(
            writes.map((write) => write.action),
            ['new', 'edit'],
          );
        },
      );
      await t.test(
        'native individual confirmation cancellation, last-page deletion, selection and bulk deletion remain functional',
        async () => {
          reset(11);
          await open('?page=2&perPage=10');
          await page.click('[data-id="111"] summary');
          await page.click('[data-id="111"] [data-testid="action-delete"]');
          await page.waitForSelector('dialog[open]');
          await page.keyboard.press('Escape');
          assert.equal(rows.length, 11);
          assert.deepEqual(writes, []);
          await page.click('[data-id="111"] summary');
          await page.click('[data-id="111"] [data-testid="action-delete"]');
          await page.waitForSelector('dialog[open]:not([aria-busy="true"])');
          await page.click('dialog .splice-admin-delete-confirm');
          await page.waitForFunction(() => document.querySelectorAll('tbody [data-id]').length === 10);
          await ready();
          assert.equal(new URL(page.url()).searchParams.get('page'), '1');
          assert.deepEqual(writes, [{ action: 'delete', id: 111 }]);
          await page.click('[data-id="101"] input[type="checkbox"]');
          await page.click('[data-id="102"] input[type="checkbox"]');
          await page.waitForSelector('caption [data-testid="action-bulkDelete"]');
          await page.click('caption [data-testid="action-bulkDelete"]');
          await page.waitForSelector('dialog[open]:not([aria-busy="true"])');
          assert.equal(
            await page.$eval('dialog .splice-admin-delete-confirm', (n) => n.textContent),
            'Delete 2 Aliases',
          );
          await page.click('dialog .splice-admin-delete-confirm');
          await page.waitForFunction(() => document.querySelectorAll('tbody [data-id]').length === 8);
          await ready();
          assert.equal(rows.length, 8);
          assert.deepEqual(
            writes.map((write) => write.id),
            [111, 101, 102],
          );
          assert.equal(await page.$('dialog.splice-admin-delete-modal'), null);
        },
      );
      await t.test(
        'all five interfaces, complete values, cancellation, generated fields, validation and mobile bounds',
        async () => {
          reset(35);
          const showPath = `${listPath}/records/101/show`;
          await page.goto(base + showPath, { waitUntil: 'networkidle0' });
          await page.waitForSelector('.splice-admin-details-card');
          assert.deepEqual(
            await page.$$eval('.splice-admin-details-card dt', (nodes) => nodes.map((n) => n.textContent)),
            ['ID', 'Term', 'Synonym', 'Status', 'Created At', 'Updated At'],
          );
          await page.screenshot({ path: join(artifacts, 'show-desktop.png'), fullPage: true });
          await page.click('[data-testid="action-edit"]');
          await page.waitForSelector('input[name="term"]');
          for (const key of ['id', 'created_at', 'updated_at'])
            assert.equal(await page.$(`input[name="${key}"]`), null);
          await page.screenshot({ path: join(artifacts, 'edit-desktop.png'), fullPage: true });
          await page.locator('input[name="term"]').fill('X'.repeat(256));
          await page.focus('input[name="synonym"]');
          await page.click('[data-testid="button-save"], [data-css="SearchAlias-edit-drawer-submit"]');
          await page
            .waitForFunction(
              () => document.querySelector('.splice-admin-form-card')?.textContent.includes('Term must contain'),
              { timeout: 5000 },
            )
            .catch(async (error) => {
              await page.screenshot({ path: join(artifacts, 'validation-debug.png') });
              throw new Error(
                error.message + '\n' + (await page.$eval('[data-css="app-content"]', (n) => n.textContent)),
              );
            });
          assert.equal(writes.length, 0);
          await page.screenshot({ path: join(artifacts, 'edit-validation-error.png'), fullPage: true });
          await clickText('.splice-admin-form-actions button', 'Cancel');
          await ready();
          await page.click('[data-testid="action-new"]');
          await page.waitForSelector('input[name="term"]');
          // Reload for the review capture so the earlier validation notice does not cover this clean form.
          await page.goto(base + `${listPath}/actions/new`, { waitUntil: 'networkidle0' });
          await page.waitForSelector('input[name="term"]');
          await page.screenshot({ path: join(artifacts, 'create-desktop.png'), fullPage: true });
          await page.type('input[name="term"]', 'Disposable default alias');
          await page.type('input[name="synonym"]', 'Default synonym');
          await page.click('[data-css="SearchAlias-new-drawer-submit"]');
          await ready();
          assert.equal(rows.find((r) => r.term === 'Disposable default alias').is_active, 1);
          reset(35);
          await open('?page=2&perPage=10&sortBy=id&direction=asc');
          await page.click('[data-id="111"] summary');
          await page.click('[data-id="111"] [data-testid="action-delete"]');
          await page.waitForSelector('dialog[open]:not([aria-busy="true"])');
          assert.ok((await page.$eval('dialog', (n) => n.textContent)).includes('111'));
          await page.screenshot({ path: join(artifacts, 'delete-desktop.png'), fullPage: true });
          assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Cancel');
          await page.keyboard.down('Shift');
          await page.keyboard.press('Tab');
          await page.keyboard.up('Shift');
          assert.equal(await page.evaluate(() => !!document.activeElement.closest('dialog')), true);
          await page.keyboard.press('Escape');
          assert.equal(rows.length, 35);
          assert.equal(new URL(page.url()).searchParams.get('page'), '2');
          await page.click('thead input[type="checkbox"]');
          await page.click('caption [data-testid="action-bulkDelete"]');
          await page.waitForSelector('dialog[open]:not([aria-busy="true"])');
          assert.equal(await page.$$eval('dialog tbody tr', (nodes) => nodes.length), 10);
          await page.screenshot({ path: join(artifacts, 'bulk-delete-desktop.png'), fullPage: true });
          for (const width of [390, 320]) {
            await page.setViewport({ width, height: 850 });
            const bounds = await page.$eval('dialog', (n) => ({
              left: n.getBoundingClientRect().left,
              right: n.getBoundingClientRect().right,
              bottom: n.getBoundingClientRect().bottom,
            }));
            assert.ok(bounds.left >= 0 && bounds.right <= width && bounds.bottom <= 850);
            await page.screenshot({ path: join(artifacts, `bulk-delete-${width}.png`), fullPage: true });
          }
          await clickText('dialog footer button', 'Cancel');
          assert.equal(rows.length, 35);
          assert.equal(await page.$$eval('tbody input:checked', (nodes) => nodes.length), 10);
          for (const width of [390, 320]) {
            await page.setViewport({ width, height: 850 });
            for (const [name, path, selector] of [
              ['show', showPath, '.splice-admin-details-card'],
              ['edit', `${listPath}/records/101/edit`, 'input[name="term"]'],
              ['create', `${listPath}/actions/new`, 'input[name="term"]'],
            ]) {
              await page.goto(base + path, { waitUntil: 'networkidle0' });
              await page.waitForSelector(selector);
              assert.equal(await page.$eval('[data-css="app-content"]', (n) => n.scrollWidth > n.clientWidth), false);
              await page.screenshot({ path: join(artifacts, `${name}-${width}.png`), fullPage: true });
            }
            await open();
            await page.click('[data-id="101"] summary');
            await page.click('[data-id="101"] [data-testid="action-delete"]');
            await page.waitForSelector('dialog[open]:not([aria-busy="true"])');
            await page.screenshot({ path: join(artifacts, `delete-${width}.png`), fullPage: true });
            await page.keyboard.press('Escape');
          }
          await page.setViewport({ width: 1440, height: 1100 });
        },
      );
      await t.test(
        'duplicate prevention, exact IDs, partial success and failed preview without automatic retry',
        async () => {
          reset(35);
          await open('?page=2&perPage=10&sortBy=id&direction=asc');
          await page.click('thead input[type="checkbox"]');
          await page.click('caption [data-testid="action-bulkDelete"]');
          await page.waitForSelector('dialog[open]:not([aria-busy="true"])');
          const before = requests.filter((r) => r.method === 'POST').length;
          await page.$eval('dialog .splice-admin-delete-confirm', (n) => {
            n.click();
            n.click();
          });
          await page.waitForFunction(() => !document.querySelector('dialog[open]'));
          await ready();
          assert.equal(requests.filter((r) => r.method === 'POST').length - before, 1);
          assert.deepEqual(
            writes.map((w) => w.id).sort((a, b) => a - b),
            Array.from({ length: 10 }, (_, i) => 111 + i),
          );
          assert.equal(rows.length, 25);
          assert.equal(new URL(page.url()).searchParams.get('page'), '2');
          assert.equal(new URL(page.url()).searchParams.get('sortBy'), 'id');
          reset(4);
          await open();
          const originalDelete = resource.delete.bind(resource);
          resource.delete = async (id, context) => {
            if (String(id) === '102') throw new Error('Disposable simulated failure');
            return originalDelete(id, context);
          };
          try {
            await page.click('[data-id="101"] input');
            await page.click('[data-id="102"] input');
            await page.click('caption [data-testid="action-bulkDelete"]');
            await page.waitForSelector('dialog[open]:not([aria-busy="true"])');
            const count = requests.filter((r) => r.method === 'POST').length;
            await page.click('dialog .splice-admin-delete-confirm');
            await page.waitForFunction(() =>
              document.querySelector('dialog [role="alert"]')?.textContent.includes('will not be retried'),
            );
            assert.equal(await page.$eval('dialog .splice-admin-delete-confirm', (n) => n.disabled), true);
            assert.ok(rows.some((r) => r.id === 102));
            assert.ok(!rows.some((r) => r.id === 101));
            await page.screenshot({ path: join(artifacts, 'bulk-partial-error.png'), fullPage: true });
            assert.equal(requests.filter((r) => r.method === 'POST').length - count, 1);
            await clickText('dialog footer button', 'Close and refresh');
            await ready();
          } finally {
            resource.delete = originalDelete;
          }
          reset(4);
          await open();
          await page.click('[data-id="101"] input');
          await page.click('[data-id="102"] input');
          rows.splice(
            rows.findIndex((r) => r.id === 102),
            1,
          );
          await page.click('caption [data-testid="action-bulkDelete"]');
          await page.waitForSelector('dialog [role="alert"]');
          assert.equal(await page.$eval('dialog .splice-admin-delete-confirm', (n) => n.disabled), true);
          assert.equal(writes.length, 0);
          assert.equal(await page.$$eval('dialog tbody tr', (n) => n.length), 2);
          await page.keyboard.press('Escape');
          reset(4);
          await open();
          const action = resource.decorate().actions.delete.action;
          const originalAccess = action.isAccessible;
          try {
            action.isAccessible = false;
            await page.click('[data-id="101"] summary');
            await page.click('[data-id="101"] [data-testid="action-delete"]');
            await page.waitForSelector('dialog [role="alert"]');
            assert.equal(await page.$eval('dialog .splice-admin-delete-confirm', (n) => n.disabled), true);
            assert.equal(writes.length, 0);
            await page.keyboard.press('Escape');
          } finally {
            action.isAccessible = originalAccess;
          }
        },
      );
      await t.test(
        'individual failure, lost response, duplicate form submission, loading locks and focus restoration',
        async () => {
          reset(4);
          await open();
          const originalDelete = resource.delete.bind(resource);
          let releaseDeletion;
          resource.delete = async (id, context) => {
            await new Promise((done) => {
              releaseDeletion = done;
            });
            return originalDelete(id, context);
          };
          try {
            await page.click('[data-id="101"] summary');
            await page.click('[data-id="101"] [data-testid="action-delete"]');
            await page.waitForSelector('dialog[open]:not([aria-busy="true"])');
            const before = requests.filter((r) => r.method === 'POST').length;
            await page.$eval('dialog .splice-admin-delete-confirm', (n) => {
              n.click();
              n.click();
            });
            await page.waitForSelector('dialog[aria-busy="true"]');
            await page.keyboard.press('Escape');
            assert.ok(await page.$('dialog[open]'));
            assert.equal(await page.$eval('dialog footer button', (n) => n.disabled), true);
            while (!releaseDeletion) await new Promise((done) => setTimeout(done, 10));
            releaseDeletion();
            await page.waitForFunction(() => !document.querySelector('dialog[open]'));
            await ready();
            assert.equal(requests.filter((r) => r.method === 'POST').length - before, 1);
          } finally {
            releaseDeletion?.();
            resource.delete = originalDelete;
          }
          reset(4);
          await open();
          resource.delete = async () => {
            throw new Error('Disposable individual deletion failure');
          };
          try {
            await page.click('[data-id="101"] summary');
            await page.click('[data-id="101"] [data-testid="action-delete"]');
            await page.waitForSelector('dialog[open]:not([aria-busy="true"])');
            await page.click('dialog .splice-admin-delete-confirm');
            await page.waitForSelector('dialog [role="alert"]');
            assert.ok(
              (await page.$eval('dialog [role="alert"]', (n) => n.textContent)).includes('still present IDs: 101'),
            );
            assert.equal(rows.length, 4);
            await page.screenshot({ path: join(artifacts, 'individual-delete-error.png'), fullPage: true });
            await clickText('dialog footer button', 'Close and refresh');
            await ready();
          } finally {
            resource.delete = originalDelete;
          }
          // Lose the mutation response after it reaches the server: verification may observe absence,
          // but the UI must keep the outcome uncertain and never replay the POST.
          // A local API error models a lost/unusable response after a real model deletion.
          resource.delete = async (id, context) => {
            await originalDelete(id, context);
            throw new Error('Response unavailable after deletion');
          };
          try {
            await page.click('[data-id="101"] summary');
            await page.click('[data-id="101"] [data-testid="action-delete"]');
            await page.waitForSelector('dialog[open]:not([aria-busy="true"])');
            const before = requests.filter((r) => r.method === 'POST').length;
            await page.click('dialog .splice-admin-delete-confirm');
            await page.waitForSelector('dialog [role="alert"]');
            assert.ok((await page.$eval('dialog [role="alert"]', (n) => n.textContent)).includes('absent IDs: 101'));
            assert.equal(requests.filter((r) => r.method === 'POST').length - before, 1);
            assert.equal(await page.$eval('dialog .splice-admin-delete-confirm', (n) => n.disabled), true);
            await clickText('dialog footer button', 'Close and refresh');
            await ready();
          } finally {
            resource.delete = originalDelete;
          }
          await page.click('[data-id="102"] summary');
          await page.click('[data-id="102"] [data-testid="action-delete"]');
          await page.waitForSelector('dialog[open]:not([aria-busy="true"])');
          await page.keyboard.press('Escape');
          assert.equal(
            await page.evaluate(() => document.activeElement.getAttribute('aria-label')),
            'Actions for record 102',
          );
          await page.click('[data-testid="action-new"]');
          await page.waitForSelector('input[name="term"]');
          await page.type('input[name="term"]', 'Only one new alias');
          await page.type('input[name="synonym"]', 'Only once');
          await page.focus('input[name="term"]');
          const before = writes.length;
          await page.$eval('form.splice-admin-form-card', (n) => {
            n.requestSubmit();
            n.requestSubmit();
          });
          await ready();
          assert.equal(writes.length - before, 1);
          assert.equal(rows.filter((r) => r.term === 'Only one new alias').length, 1);
          await page.click('[data-testid="action-new"]');
          await page.waitForSelector('input[name="term"]');
          await page.type('input[name="term"]', 'Unconfirmed create');
          await page.type('input[name="synonym"]', 'Unconfirmed');
          rejectNextPost = true;
          const beforeFailure = writes.length;
          await page.click('[data-css="SearchAlias-new-drawer-submit"]');
          await page.waitForSelector('.splice-admin-form-card [role="alert"]');
          assert.equal(writes.length, beforeFailure);
          assert.equal(await page.$eval('[data-css="SearchAlias-new-drawer-submit"]', (n) => n.disabled), true);
          await page.screenshot({ path: join(artifacts, 'create-server-error.png'), fullPage: true });
          await clickText('.splice-admin-form-actions button', 'Cancel');
          await ready();
        },
      );
      await t.test(
        'all page controls, page sizes, sorting and native filters retain server-side pagination and continuous numbers',
        async () => {
          reset();
          listDelay = 100;
          await open();
          for (const [label, pageNumber] of [
            ['Next ›', 2],
            ['Last »', 3],
            ['‹ Prev', 2],
            ['« First', 1],
          ]) {
            await clickText('.splice-admin-list-pages button', label);
            await ready();
            assert.equal(new URL(page.url()).searchParams.get('page'), String(pageNumber));
          }
          await page.click('button[aria-label="Page 3"]');
          await ready();
          assert.equal((await ids()).length, 17);
          await page.locator('input[aria-label="Go to page"]').fill('2');
          await clickText('.splice-admin-list-page-options button', 'Go');
          await ready();
          assert.equal(await page.$eval('tbody [data-row-number]', (node) => node.textContent), '26');
          for (const size of [10, 25, 50, 100]) {
            await page.select('select[aria-label="Rows per page"]', String(size));
            await ready();
            assert.equal((await ids()).length, Math.min(size, 67));
            assert.equal(queries.at(-1).take, size);
          }
          await page.select('select[aria-label="Rows per page"]', '10');
          await ready();
          await page.click('[data-css="SearchAlias-filter-button"]');
          await page.waitForSelector('input[name="filter-term"]', { visible: true });
          await page.type('input[name="filter-term"]', 'Alias term');
          await page.locator('[data-css="SearchAlias-filter-drawer-button-apply"]').click();
          await ready();
          assert.equal(new URL(page.url()).searchParams.get('perPage'), '10');
          assert.ok((await ids()).length === 10);
          await page.click('th[data-property-name="term"] a');
          await ready();
          await clickText('.splice-admin-list-pages button', 'Next ›');
          await ready();
          assert.equal(new URL(page.url()).searchParams.get('filters.term'), 'Alias term');
          assert.equal(new URL(page.url()).searchParams.get('sortBy'), 'term');
          assert.equal(await page.$eval('tbody [data-row-number]', (node) => node.textContent), '11');
          await open('?filters.is_active=0&perPage=10');
          assert.ok(
            await page.$$eval('tbody .splice-admin-alias-status', (nodes) =>
              nodes.every((node) => node.textContent === 'Inactive'),
            ),
          );
          listDelay = 0;
        },
      );
      await t.test('stale list reads cannot overwrite a newer sort or leave loading active', async () => {
        reset();
        await open();
        holdNext = true;
        await page.click('th[data-property-name="term"] a');
        await page.waitForFunction(
          () => document.querySelector('.splice-admin-list-card').getAttribute('aria-busy') === 'true',
        );
        while (!releaseRead) await new Promise((done) => setTimeout(done, 10));
        await page.click('th[data-property-name="id"] a');
        await ready();
        const current = await ids();
        releaseRead();
        releaseRead = null;
        await new Promise((done) => setTimeout(done, 150));
        assert.deepEqual(await ids(), current);
        assert.equal(await page.$eval('.splice-admin-list-card', (node) => node.getAttribute('aria-busy')), 'false');
      });
      await t.test(
        'shared scroll stability, keyboard action order, viewport bounds and desktop/mobile screenshots',
        async () => {
          const measurements = [];
          for (const width of [1440, 1024, 768, 390, 320]) {
            reset();
            await page.setViewport({ width, height: 850 });
            await open();
            await page.$eval('.splice-admin-list-footer', (node) => node.scrollIntoView({ block: 'end' }));
            const snapshot = () =>
              page.$eval('.splice-admin-list-footer', (node) => ({
                top: node.getBoundingClientRect().top,
                scroll: document.querySelector('[data-css="app-content"]').scrollTop,
              }));
            const before = await snapshot();
            await clickText('.splice-admin-list-pages button', 'Next ›');
            await ready();
            const after = await snapshot();
            assert.ok(Math.abs(before.top - after.top) <= 1);
            assert.ok(Math.abs(before.scroll - after.scroll) <= 1);
            measurements.push({ width, before, after });
            await checkActionMenu({ page, upward: true });
            await page.focus('tbody tr:last-child summary');
            await page.keyboard.press('Enter');
            for (const label of ['View', 'Edit', 'Delete']) {
              await page.keyboard.press('Tab');
              assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), label);
            }
            await page.keyboard.press('Escape');
            assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SUMMARY');
            assert.equal(
              await page.$eval('[data-css="app-content"]', (node) => node.scrollWidth > node.clientWidth),
              false,
            );
            if ([1440, 390].includes(width)) {
              reset(4);
              rows.forEach((row, index) => {
                row.id = index + 1;
                row.is_active = 1;
              });
              await open();
              await page.$eval('.splice-admin-list-table', (node) => (node.scrollLeft = 0));
              await page.$eval('[data-css="app-content"]', (node) => (node.scrollTop = 0));
              const height = await page.$eval('[data-css="app-content"]', (node) => node.scrollHeight);
              await page.setViewport({ width, height: Math.max(1000, height) });
              await page.screenshot({ path: join(artifacts, `search-alias-${width}.png`), fullPage: true });
              await page.$eval('tbody tr:last-child summary', (node) =>
                node.scrollIntoView({ block: 'end', inline: 'end' }),
              );
              await page.click('tbody tr:last-child summary');
              await page.waitForSelector('.splice-admin-row-action-links:popover-open');
              await page.screenshot({ path: join(artifacts, `search-alias-actions-${width}.png`), fullPage: true });
            }
          }
          await writeFile(join(artifacts, 'scroll-measurements.json'), JSON.stringify(measurements, null, 2));
          assert.deepEqual(errors, []);
          assert.ok(
            requests
              .filter((request) => request.method === 'POST')
              .every((request) => request.path.startsWith('/admin/api/resources/SearchAlias/')),
          );
          assert.equal(AppDataSource.isInitialized, false);
        },
      );
    } finally {
      releaseRead?.();
      await browser?.close();
      if (server) await new Promise((done) => server.close(done));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
