import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import express from 'express';
import puppeteer from 'puppeteer';
import { AppDataSource } from '../src/db/data-source.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { OntologyClasses } from '../src/db/entities/OntologyClass.ts';
import { OntologyRelations } from '../src/db/entities/OntologyRelation.ts';
import { SearchController } from '../src/controllers/SearchController.ts';
import { OntologyController } from '../src/controllers/OntologyController.ts';
import { meilisearchService } from '../src/services/MeilisearchService.ts';
import { hasRole } from '../src/middleware/middleware.ts';

const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const cache = resolve('node_modules/.cache/usage-dashboard');
const screenshots = '/tmp/splice-filter-drawer';

test(
  'bulk deletion UI uses authoritative matching, frozen previews and search-only recovery',
  {
    timeout: 180000,
    skip:
      !existsSync(chrome) || !existsSync(cache + '/bootstrap.min.css')
        ? 'Requires local Chrome and cached Bootstrap'
        : false,
  },
  async (t) => {
    // Real templates, browser code, query parsing, predicates and scope verification. Mutations are HTTP fixtures.
    // No application startup, live catalog, database connection, or real search transport is used.
    const original = {
      repository: AppDataSource.getRepository,
      initialize: AppDataSource.initialize,
      runner: AppDataSource.createQueryRunner,
      index: meilisearchService.index,
      client: meilisearchService.client,
    };
    let rows,
      tokens,
      previews,
      executions,
      recoveries,
      individualRequests,
      previewMode,
      executeMode,
      recoveryMode,
      ceiling,
      lifetime,
      staleHits,
      heldPreview,
      heldExecution,
      holdPreview,
      holdExecution,
      heldSearch,
      holdTerms;
    const clone = (value) => structuredClone(value);
    const seed = Array.from({ length: 62 }, (_, index) => ({
      id: index + 1,
      persistentID: `urn:fixture:${index + 1}`,
      title:
        index === 0
          ? 'Preorder Traversal Exercise'
          : index === 1
            ? 'Heap Build Proficiency Exercise'
            : `Traversal Practice Exercise ${index + 1}`,
      description:
        index === 1
          ? 'Practice exercise for heap building. Choose nodes in build order.'
          : 'Practice exercise for traversal. Choose the nodes in the proper order of the traversal process.',
      platform_name: index < 42 ? 'OpenDSA' : 'CodeCheck',
      iframe_url: '/resource',
      features: [index % 2 ? 'Quiz' : 'Practice'],
      keywords: [index % 2 ? 'Heaps' : 'Binary Trees'],
      author: ['Fixture author'],
      natural_language: [index < 42 ? 'English' : 'Spanish'],
      programming_language: [index < 42 ? 'Java' : 'Python'],
      institution: [index < 42 ? 'Virginia Tech' : 'Other University'],
    }));
    const classes = [
      { id: 1, label: 'Trees' },
      { id: 2, label: 'Binary_Trees' },
      { id: 3, label: 'Heaps' },
    ];
    function reset() {
      rows = new Map(seed.map((row) => [row.id, clone(row)]));
      tokens = new Map();
      previews = [];
      executions = [];
      recoveries = [];
      individualRequests = [];
      previewMode = executeMode = recoveryMode = 'success';
      ceiling = 1000;
      lifetime = 300000;
      staleHits = null;
      heldPreview = heldExecution = heldSearch = null;
      holdPreview = holdExecution = false;
      holdTerms = null;
    }
    reset();
    AppDataSource.initialize = AppDataSource.createQueryRunner = () => {
      throw Error('Live database access forbidden');
    };
    AppDataSource.getRepository = (model) => {
      if (model === slc_item_catalog) return { find: async () => [...rows.values()].map(clone) };
      if (model === OntologyClasses) return { find: async () => clone(classes) };
      assert.equal(model, OntologyRelations);
      return { find: async () => [{ parent_class: clone(classes[0]), child_class: clone(classes[1]) }] };
    };
    meilisearchService.index = {
      async search(query) {
        const found = (staleHits || [...rows.values()]).filter((row) =>
          `${row.title} ${row.description}`.toLowerCase().includes(query.toLowerCase()),
        );
        return {
          hits: found.slice(0, ceiling).map(clone),
          totalHits: Math.min(found.length, ceiling),
          processingTimeMs: 1,
        };
      },
      getSettings: async () => ({
        searchableAttributes: ['*'],
        pagination: { maxTotalHits: ceiling },
        distinctAttribute: null,
      }),
      getDocuments: async ({ offset, limit }) => ({
        results: [...rows.values()].slice(offset, offset + limit).map(clone),
        total: rows.size,
      }),
    };
    meilisearchService.client = { tasks: { getTasks: async () => ({ results: [] }) } };
    const search = new SearchController();
    const app = express();
    app.use(express.json());
    app.set('views', resolve('src/views'));
    app.set('view engine', 'ejs');
    app.use((req, res, next) => {
      const role = req.get('x-fixture-role') || 'admin';
      req.oidc = {
        isAuthenticated: () => role !== 'guest',
        user: { sub: 'fixture-admin', nickname: role, 'https://roles': role === 'malformed' ? 'admin' : [role] },
      };
      Object.assign(res.locals, {
        user: role === 'guest' ? null : req.oidc.user,
        isAdmin: hasRole(req, 'admin'),
        showLoginButton: false,
      });
      res.cookie('fixture-session', '1', { httpOnly: true });
      next();
    });
    app.get('/catalog', (req, res) => search.searchCatalog(req, res));
    app.get('/search/results', (req, res) => {
      const respond = () => search.searchCatalogResults(req, res);
      if (holdTerms && req.query.terms === holdTerms) heldSearch = respond;
      else void respond();
    });
    app.get('/ontology/tree', (req, res) => new OntologyController().getOntologyTree(req, res));
    app.post('/usage/:event', (_req, res) => res.sendStatus(201));
    app.get('/resource', (_req, res) => res.send('Fixture resource'));
    app.get('/favicon.ico', (_req, res) => res.sendStatus(204));
    const newToken = () => randomBytes(32).toString('base64url');
    let base;
    app.use('/catalog/bulk-delete', (req, res, next) => {
      assert.equal(req.get('origin'), base);
      assert.equal(req.get('x-splice-csrf'), '1');
      assert.ok(req.is('application/json'));
      assert.match(req.get('cookie'), /fixture-session=1/);
      if (!hasRole(req, 'admin'))
        return res.status(403).json({ success: false, message: 'Administrator role required.' });
      next();
    });
    app.post('/catalog/bulk-delete/preview', async (req, res) => {
      previews.push(clone(req.body));
      const respond = async () => {
        if (previewMode === 'unauthorized')
          return res.status(403).json({ success: false, message: 'Deletion was not authorized.' });
        if (previewMode === 'limit')
          return res
            .status(413)
            .json({ success: false, message: 'A maximum of 5000 records can be confirmed at once.' });
        let ids,
          criteria = null;
        try {
          if (req.body.scope === 'selected') ids = [...new Set(req.body.ids)].sort((a, b) => a - b);
          else if (req.body.scope === 'catalog') ids = [...rows.keys()];
          else {
            const scope = await search.resolveAllMatchingIds(req.body.criteria);
            ids = scope.ids;
            criteria = scope.criteria;
          }
        } catch (error) {
          return res.status(error.status || 503).json({ success: false, message: error.message });
        }
        if (previewMode === 'blockers')
          return res.status(409).json({
            success: false,
            count: ids.length,
            blockers: [{ id: ids[0], references: 1, type: 'validation-history' }],
            canExecute: false,
            confirmationToken: null,
            message: 'Validation history prevents deletion of this scope.',
          });
        if (previewMode === 'changed-ids') ids = [ids[0] === 1 ? 2 : 1];
        const requiresAcknowledgement = req.body.scope === 'catalog' || ids.length === rows.size;
        const token = newToken(),
          expiresAt = Date.now() + lifetime;
        tokens.set(token, { ids, scope: req.body.scope, expiresAt, requiresAcknowledgement });
        return res.json({
          success: true,
          catalog: 'SLC Item Catalog',
          scope: req.body.scope,
          ids,
          count: previewMode === 'invalid-count' ? ids.length + 1 : ids.length,
          criteria,
          confirmationToken: token,
          expiresAt: new Date(expiresAt).toISOString(),
          blockers: [],
          canExecute: true,
          requiredAcknowledgement: requiresAcknowledgement ? 'DELETE SLC ITEM CATALOG' : null,
        });
      };
      if (holdPreview) heldPreview = respond;
      else await respond();
    });
    app.post('/catalog/bulk-delete/execute', (req, res) => {
      const recovery = req.body.recoveryToken !== undefined;
      (recovery ? recoveries : executions).push(clone(req.body));
      const token = recovery ? req.body.recoveryToken : req.body.confirmationToken;
      const plan = tokens.get(token);
      tokens.delete(token);
      const respond = () => {
        if (!plan || plan.expiresAt <= Date.now() || (!recovery && executeMode === 'expired')) {
          return res.status(409).json({ success: false, message: 'Confirmation expired. Create a new preview.' });
        }
        if (recovery) {
          if (recoveryMode !== 'success') {
            const replacement = newToken();
            tokens.set(replacement, { ...plan, expiresAt: Date.now() + 300000 });
            return res.status(502).json({
              success: false,
              recovered: false,
              ids: plan.ids,
              searchSynced: false,
              recoveryToken: replacement,
              recoveryExpiresAt: new Date(Date.now() + 300000).toISOString(),
              message: 'Search cleanup could not be confirmed. No database deletion was repeated.',
            });
          }
          staleHits = null;
          return res.json({ success: true, recovered: true, ids: plan.ids, searchSynced: true });
        }
        if (executeMode === 'conflict')
          return res.status(409).json({ success: false, message: 'Confirmed records changed. Create a new preview.' });
        if (executeMode === 'server-error')
          return res.status(500).json({ success: false, message: 'Database deletion could not be confirmed.' });
        if (plan.requiresAcknowledgement) assert.equal(req.body.acknowledgement, 'DELETE SLC ITEM CATALOG');
        const before = [...rows.values()].map(clone);
        plan.ids.forEach((id) => rows.delete(id));
        if (executeMode === 'network') {
          // Disconnect after a response begins, so Chromium cannot retry an unacknowledged transport request.
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.write('{');
          setTimeout(() => res.destroy(), 10);
          return;
        }
        if (executeMode === 'partial') {
          staleHits = before;
          const recoveryToken = newToken();
          tokens.set(recoveryToken, { ids: plan.ids, expiresAt: Date.now() + 300000 });
          return res.status(502).json({
            success: false,
            deleted: true,
            ids: plan.ids,
            count: plan.ids.length,
            searchSynced: false,
            recoveryToken,
            recoveryExpiresAt: new Date(Date.now() + 300000).toISOString(),
            message: `${plan.ids.length} records were deleted from the database, but search cleanup remains unconfirmed.`,
          });
        }
        return res.json({ success: true, deleted: true, ids: plan.ids, count: plan.ids.length, searchSynced: true });
      };
      if (holdExecution) heldExecution = respond;
      else respond();
    });
    app.post('/catalog/:id', (req, res) => {
      individualRequests.push(req.params.id);
      res.status(500).json({ success: false });
    });
    app.use(express.static(resolve('src/public')));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
    let browser;
    try {
      await mkdir(screenshots, { recursive: true });
      browser = await puppeteer.launch({ executablePath: chrome, headless: true });
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', (request) => {
        if (request.url().startsWith(base)) return request.continue();
        const asset = request.url().includes('/css/bootstrap.min.css')
          ? 'bootstrap.min.css'
          : request.url().includes('/js/bootstrap.bundle.min.js')
            ? 'bootstrap.bundle.min.js'
            : null;
        if (!asset) return request.abort();
        return request.respond({
          status: 200,
          contentType: asset.endsWith('.css') ? 'text/css' : 'application/javascript',
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-headers': 'x-fixture-role',
            'access-control-allow-methods': 'GET, OPTIONS',
          },
          body: readFileSync(cache + '/' + asset),
        });
      });
      async function open(path = '/catalog', role = 'admin', width = 1600) {
        await page.setExtraHTTPHeaders({ 'x-fixture-role': role });
        await page.setViewport({ width, height: 1000 });
        await page.goto(base + path, { waitUntil: 'networkidle0' });
        await page.waitForSelector('.pagination[aria-busy="false"]');
      }
      const count = () => page.$eval('#catalogBulkDelete', (node) => Number(node.textContent.match(/\((\d+)\)/)[1]));
      async function openDrawer() {
        await page.click('#catalogFiltersToggle');
        await page.waitForSelector('#catalogFilterDrawer.show');
        await page.waitForFunction(() => document.activeElement.id === 'catalogFilterDrawer');
      }
      async function closeDrawer() {
        await page.click('#catalogFilterDrawer .btn-close');
        await page.waitForSelector('#catalogFilterDrawer.show', { hidden: true });
        await page.waitForSelector('.offcanvas-backdrop', { hidden: true });
        await page.waitForFunction(
          () => getComputedStyle(document.getElementById('catalogFilterDrawer')).visibility === 'hidden',
        );
      }
      async function chooseFilter(key, value) {
        await page.$eval(`[data-filter-options="${key}"]`, (node) => {
          node.style.display = '';
        });
        const response = page.waitForResponse((result) => result.url().startsWith(base + '/search/results?'));
        const checkbox = await page.$(`[data-filter-option="${key}"][value="${value}"]`);
        await (await checkbox.$('xpath/..')).click();
        await response;
        await page.waitForFunction(() => !document.getElementById('catalogShowResults').disabled);
      }
      async function filter(key, value) {
        await openDrawer();
        await chooseFilter(key, value);
        await closeDrawer();
      }
      async function selectMatching() {
        if (await page.$eval('#catalogSelectionBar', (node) => node.hidden)) {
          await page.click('.catalog-select-record');
        }
        await page.click('#catalogSelectMatching');
      }
      async function action() {
        await page.click('#catalogBulkDelete');
      }
      async function modal() {
        await page.waitForSelector('#catalogDeleteModal.show');
        await page.waitForFunction(() => document.activeElement.id === 'catalogDeleteCancel');
      }
      async function close() {
        await page.click('#catalogDeleteCancel');
        await page.waitForSelector('#catalogDeleteModal.show', { hidden: true });
        await page.waitForFunction(() => !document.body.classList.contains('modal-open'));
      }
      async function feedback(text) {
        await page.waitForFunction(
          (expected) =>
            document.getElementById('catalogDeleteFeedbackHeading').textContent === expected &&
            document.getElementById('catalogDeleteToast').classList.contains('show'),
          {},
          text,
        );
      }
      async function executeAndWait() {
        await page.click('#catalogDeleteConfirm');
        await page.waitForSelector('#catalogDeleteModal.show', { hidden: true });
        await page.waitForFunction(() => !document.body.classList.contains('modal-open'));
      }

      await t.test(
        'guests, non-admins and malformed roles retain the six normal columns and no administrative controls',
        async () => {
          for (const role of ['guest', 'contributor', 'malformed']) {
            await open('/catalog', role);
            assert.match(await page.evaluate(() => getComputedStyle(document.body).fontFamily), /system-ui/);
            assert.equal(
              await page.$(
                '#catalogBulkDelete, #catalogSelectPage, .catalog-select-record, .catalog-delete-selection, #catalogDeleteModal',
              ),
              null,
            );
            assert.equal(await page.$$eval('thead th', (nodes) => nodes.length), 6);
          }
          await open();
          assert.equal(await page.$$eval('thead th', (nodes) => nodes.length), 8);
          assert.equal(await page.$$eval('.catalog-select-record', (nodes) => nodes.length), 25);
        },
      );
      await t.test('the single danger button is the only selected count and is disabled at zero', async () => {
        reset();
        await open();
        assert.equal(await page.$eval('#catalogBulkDeleteLabel', (node) => node.textContent), 'Delete records (0)');
        assert.equal(await page.$eval('#catalogBulkDelete', (node) => node.disabled), true);
        assert.equal(await page.$eval('#catalogBulkDelete', (node) => node.classList.contains('btn-danger')), true);
        assert.ok(await page.$('#catalogBulkDelete .catalog-trash-icon'));
        assert.equal(
          await page.$(
            '#catalogBulkDelete.dropdown-toggle, [data-bulk-scope], #catalogBulkSidebarCount, #catalogBulkToolbarCount',
          ),
          null,
        );
        assert.equal(await page.$eval('#catalogMatchingExplanation', (node) => node.hidden), true);
        await action();
        assert.equal(previews.length, 0);
        assert.equal(executions.length, 0);
      });
      await t.test(
        'drawer uses full table width and closes with keyboard, close button and backdrop without changing selection',
        async () => {
          reset();
          await open();
          assert.equal(await page.$('.search-sidebar'), null);
          assert.equal(await page.$eval('#catalogSelectionBar', (node) => node.hidden), true);
          const widths = await page.evaluate(() => ({
            content: document.querySelector('.search-content').getBoundingClientRect().width,
            table: document.querySelector('.catalog-table-scroll').getBoundingClientRect().width,
          }));
          assert.ok(widths.content > 1200 && Math.abs(widths.content - widths.table) < 1);
          await page.screenshot({ path: screenshots + '/desktop-closed.png' });
          await page.click('#catalogSelectPage');
          await openDrawer();
          await page.screenshot({ path: screenshots + '/desktop-open.png' });
          assert.equal(await page.$eval('#catalogFiltersToggle', (node) => node.getAttribute('aria-expanded')), 'true');
          for (let i = 0; i < 8; i++) {
            await page.keyboard.press('Tab');
            assert.equal(
              await page.evaluate(() =>
                document.getElementById('catalogFilterDrawer').contains(document.activeElement),
              ),
              true,
            );
          }
          await closeDrawer();
          assert.equal(await page.evaluate(() => document.activeElement.id), 'catalogFiltersToggle');
          await openDrawer();
          await page.keyboard.press('Escape');
          await page.waitForSelector('.offcanvas-backdrop', { hidden: true });
          await page.waitForFunction(
            () => getComputedStyle(document.getElementById('catalogFilterDrawer')).visibility === 'hidden',
          );
          await openDrawer();
          await page.mouse.click(1000, 500);
          await page.waitForSelector('.offcanvas-backdrop', { hidden: true });
          await page.waitForFunction(
            () => getComputedStyle(document.getElementById('catalogFilterDrawer')).visibility === 'hidden',
          );
          assert.equal(await count(), 25);
          assert.equal(previews.length, 0);
          assert.equal(executions.length, 0);
        },
      );
      await t.test(
        'live drawer chips, active indicators, removal and Clear all share existing filter semantics',
        async () => {
          reset();
          await open();
          await openDrawer();
          await chooseFilter('tools', 'OpenDSA');
          assert.equal(await page.$eval('#catalogShowResults', (node) => node.textContent), 'Show 42 results');
          await chooseFilter('tools', 'CodeCheck');
          await chooseFilter('features', 'Practice');
          assert.equal(await page.$eval('#catalogShowResults', (node) => node.textContent), 'Show 31 results');
          assert.equal(await page.$eval('#catalogFiltersLabel', (node) => node.textContent), 'Filters (3)');
          await page.click('#catalogShowResults');
          await page.waitForSelector('.offcanvas-backdrop', { hidden: true });
          await page.waitForFunction(
            () => getComputedStyle(document.getElementById('catalogFilterDrawer')).visibility === 'hidden',
          );
          await page.click('[data-filter-key="tools"][data-filter-value="CodeCheck"]');
          await page.waitForFunction(() => document.getElementById('recordCount').textContent.includes('of 21'));
          assert.equal(await page.$eval('#catalogFiltersLabel', (node) => node.textContent), 'Filters (2)');
          assert.equal(
            await page.$eval('[data-filter-option="tools"][value="CodeCheck"]', (node) => node.checked),
            false,
          );
          await openDrawer();
          assert.equal(await page.$eval('[data-filter-option="tools"][value="OpenDSA"]', (node) => node.checked), true);
          await page.click('#catalogClearFilters');
          await page.waitForFunction(
            () => document.getElementById('catalogShowResults').textContent === 'Show 62 results',
          );
          assert.equal(await page.$eval('#catalogActiveFilters', (node) => node.hidden), true);
          assert.equal(await page.$$eval('[data-filter-option]:checked', (nodes) => nodes.length), 0);
          await closeDrawer();
          assert.equal(new URL(page.url()).searchParams.has('tools'), false);
        },
      );
      await t.test(
        'unknown URL filters and clicked keywords remain removable without flattening ontology',
        async () => {
          reset();
          await open('/catalog?tools=Missing');
          assert.equal(await page.$eval('#catalogShowResults', (node) => node.textContent), 'Show 0 results');
          await page.click('[data-filter-key="tools"][data-filter-value="Missing"]');
          await page.waitForFunction(() => document.getElementById('recordCount').textContent.includes('of 62'));
          await page.click('tbody .keyword-link');
          await page.waitForFunction(() => document.getElementById('recordCount').textContent.includes('of 31'));
          await page.click('[data-filter-key="keyword"]');
          await page.waitForFunction(() => document.getElementById('recordCount').textContent.includes('of 62'));
          await openDrawer();
          assert.ok(await page.$('.ontology-filter-node .ontology-filter-children .ontology-filter-node'));
          await closeDrawer();
        },
      );
      await t.test('public and contributor users can filter and remove chips without administrative UI', async () => {
        for (const role of ['guest', 'contributor']) {
          reset();
          await open('/catalog', role);
          await filter('tools', 'CodeCheck');
          assert.equal(await page.$eval('#catalogFiltersLabel', (node) => node.textContent), 'Filters (1)');
          assert.match(await page.$eval('#recordCount', (node) => node.textContent), /of 20/);
          assert.equal(
            await page.$(
              '#catalogBulkDelete, #catalogSelectionBar, .catalog-select-record, .catalog-row-actions-toggle, #catalogDeleteModal',
            ),
            null,
          );
          await page.click('.catalog-active-filter');
          await page.waitForFunction(() => document.getElementById('recordCount').textContent.includes('of 62'));
          assert.equal(await page.$eval('#catalogActiveFilters', (node) => node.hidden), true);
        }
      });
      await t.test('contextual matching checkbox selects every filtered page and hides after clearing', async () => {
        reset();
        await open('/catalog?tools=OpenDSA');
        assert.equal(await page.$eval('#catalogSelectionBar', (node) => node.hidden), true);
        await page.click('#catalogSelectPage');
        assert.equal(await count(), 25);
        assert.equal(await page.$eval('#catalogSelectionBar', (node) => node.hidden), false);
        assert.equal(await page.$eval('#catalogSelectMatching', (node) => node.indeterminate), true);
        await selectMatching();
        assert.equal(await count(), 42);
        assert.equal(await page.$eval('#catalogSelectMatching', (node) => node.checked), true);
        await page.screenshot({ path: screenshots + '/desktop-selection.png' });
        await selectMatching();
        assert.equal(await count(), 0);
        assert.equal(await page.$eval('#catalogSelectionBar', (node) => node.hidden), true);
        await page.click('.catalog-select-record');
        await page.click('#catalogClearSelection');
        assert.equal(await page.$eval('#catalogSelectionBar', (node) => node.hidden), true);
        assert.equal(executions.length, 0);
      });
      await t.test('mobile drawer scrolls, traps focus and returns to a usable full-width catalog', async () => {
        reset();
        await open('/catalog?tools=OpenDSA', 'admin', 390);
        await page.setViewport({ width: 390, height: 740 });
        await page.screenshot({ path: screenshots + '/mobile-closed.png', fullPage: true });
        await openDrawer();
        await page.screenshot({ path: screenshots + '/mobile-open.png' });
        const bounds = await page.$eval('#catalogFilterDrawer', (node) => ({
          width: node.getBoundingClientRect().width,
          scrolls:
            node.querySelector('.offcanvas-body').scrollHeight > node.querySelector('.offcanvas-body').clientHeight,
        }));
        assert.ok(bounds.width <= 390 && bounds.scrolls);
        await page.$eval('#catalogShowResults', (node) => node.scrollIntoView());
        await page.click('#catalogShowResults');
        await page.waitForSelector('.offcanvas-backdrop', { hidden: true });
        await page.waitForFunction(
          () => getComputedStyle(document.getElementById('catalogFilterDrawer')).visibility === 'hidden',
        );
        await page.click('#catalogSelectPage');
        await page.screenshot({ path: screenshots + '/mobile-selection.png' });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      });
      await t.test(
        'single selected record is prominent and partial selections have compact confirmed details',
        async () => {
          reset();
          await open();
          await page.click('.catalog-select-record');
          await action();
          await modal();
          assert.equal(await page.$eval('#catalogDeleteTitle', (node) => node.textContent), seed[0].title);
          assert.equal(await page.$eval('#catalogDeleteButtonLabel', (node) => node.textContent), 'Delete 1 record');
          assert.equal(
            await page.$eval('#catalogSelectedRecordsLabel', (node) => node.textContent),
            'View selected records (1)',
          );
          assert.equal(await page.$eval('#catalogSelectedRecords', (node) => node.open), false);
          assert.equal(
            await page.$eval('#catalogSelectedRecordsList li', (node) => node.textContent),
            `${seed[0].title} — ID: 1`,
          );
          await close();
          await page.click('#catalogSelectPage');
          await action();
          await modal();
          assert.equal(await page.$eval('#catalogDeleteButtonLabel', (node) => node.textContent), 'Delete 25 records');
          assert.equal(await page.$eval('#catalogSelectedRecords', (node) => node.open), false);
          assert.equal(await page.$eval('#catalogBulkAcknowledgement', (node) => node.hidden), true);
          assert.equal(
            await page.$eval('#catalogBulkConfirmationStatus', (node) => node.textContent),
            'Selection verified.',
          );
          await close();
          assert.equal(executions.length, 0);
        },
      );
      await t.test('button counts follow manual, page and all-page selections at catalog scale', async () => {
        reset();
        rows = new Map(
          Array.from({ length: 462 }, (_, index) => [
            index + 1,
            { ...clone(seed[0]), id: index + 1, persistentID: `urn:fixture:${index + 1}` },
          ]),
        );
        rows.get(462).title = '';
        rows.get(462).platform_name = '';
        await open();
        const checkboxes = await page.$$('.catalog-select-record');
        for (const checkbox of checkboxes.slice(0, 5)) await checkbox.click();
        assert.equal(await count(), 5);
        await page.select('#itemsPerPage', '100');
        await page.click('#catalogSelectPage');
        assert.equal(await count(), 100);
        await action();
        await modal();
        assert.deepEqual(previews.at(-1), { scope: 'selected', ids: Array.from({ length: 100 }, (_, i) => i + 1) });
        assert.equal(await page.$eval('#catalogBulkAcknowledgement', (node) => node.hidden), true);
        await close();
        await selectMatching();
        assert.equal(await count(), 462);
        await action();
        await modal();
        assert.equal(previews.at(-1).ids.length, 462);
        assert.equal(
          await page.$eval('#catalogSelectedRecordsLabel', (node) => node.textContent),
          'View selected records (462)',
        );
        assert.equal(await page.$eval('#catalogSelectedRecords', (node) => node.open), false);
        assert.equal(await page.$$eval('#catalogSelectedRecordsList li', (nodes) => nodes.length), 462);
        assert.equal(
          await page.$eval('#catalogSelectedRecordsList li:last-child', (node) => node.textContent),
          'ID: 462',
        );
        assert.equal(await page.$eval('#catalogDeleteButtonLabel', (node) => node.textContent), 'Delete 462 records');
        assert.equal(
          await page.$eval('#catalogBulkAcknowledgement .alert', (node) => node.classList.contains('alert-warning')),
          true,
        );
        await page.focus('#catalogSelectedRecordsLabel');
        await page.keyboard.press('Enter');
        const scroll = await page.$eval('#catalogSelectedRecords [role="region"]', (node) => ({
          height: node.clientHeight,
          total: node.scrollHeight,
        }));
        assert.ok(scroll.height <= 200 && scroll.total > scroll.height);
        await page.focus('#catalogSelectedRecordsLabel');
        await page.keyboard.press('Space');
        assert.equal(await page.$eval('#catalogSelectedRecords', (node) => node.open), false);
        await close();
        await page.setViewport({ width: 390, height: 844 });
        await action();
        await modal();
        assert.equal(await page.$eval('#catalogSelectedRecords', (node) => node.open), false);
        await page.click('#catalogSelectedRecordsLabel');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({ path: '/tmp/splice-content-compact-mobile.png', fullPage: false });

        assert.equal(await page.$eval('#catalogBulkAcknowledgement', (node) => node.hidden), false);
        assert.equal(await page.$eval('#catalogDeleteConfirm', (node) => node.disabled), true);
        await close();
        await page.click('#catalogClearSelection');
        assert.equal(await count(), 0);
        assert.equal(await page.$eval('#catalogBulkDelete', (node) => node.disabled), true);
        assert.equal(executions.length, 0);
      });
      await t.test(
        'individual and current-page selection are blue, indeterminate, reversible and non-destructive',
        async () => {
          reset();
          await open();
          await page.click('.catalog-select-record');
          assert.equal(await count(), 1);
          assert.equal(await page.$eval('#catalogSelectPage', (node) => node.indeterminate), true);
          assert.equal(await page.$eval('tbody tr', (node) => node.classList.contains('catalog-row-selected')), true);
          await page.click('#catalogSelectPage');
          assert.equal(await count(), 25);
          await page.click('#catalogSelectPage');
          assert.equal(await count(), 0);
          assert.equal(previews.length, 0);
          assert.equal(executions.length, 0);
          assert.equal(individualRequests.length, 0);
        },
      );
      await t.test(
        'manual selections survive pagination and page-size changes; Clear selection empties the Set',
        async () => {
          await page.click('.catalog-select-record');
          await page.evaluate(() =>
            [...document.querySelectorAll('.pagination-list button[data-page-number]')]
              .find((node) => node.textContent === '2')
              .click(),
          );
          await page.click('.catalog-select-record');
          assert.equal(await count(), 2);
          await page.select('#itemsPerPage', '10');
          assert.equal(await count(), 2);
          assert.equal(await page.$eval('.catalog-select-record', (node) => node.checked), true);
          await page.click('#catalogClearSelection');
          assert.equal(await count(), 0);
          assert.equal(await page.$eval('#catalogSelectPage', (node) => node.indeterminate || node.checked), false);
        },
      );
      await t.test(
        'all matching selection spans pages and updates after multiple tools and combined filters',
        async () => {
          reset();
          await open();
          await selectMatching();
          assert.equal(await count(), 62);
          await filter('tools', 'OpenDSA');
          assert.equal(await count(), 0);
          await selectMatching();
          assert.equal(await count(), 42);
          await filter('tools', 'CodeCheck');
          assert.equal(await count(), 0);
          await selectMatching();
          assert.equal(await count(), 62);
          await filter('features', 'Practice');
          assert.equal(await count(), 0);
          await selectMatching();
          assert.equal(await count(), 31);
          await filter('natural_language', 'English');
          await selectMatching();
          assert.equal(await count(), 21);
          await filter('programming_language', 'Java');
          await selectMatching();
          assert.equal(await count(), 21);
          await filter('institution', 'Virginia Tech');
          await selectMatching();
          assert.equal(await count(), 21);
          await filter('keywords', 'Trees');
          await selectMatching();
          assert.equal(await count(), 21);
          assert.equal(executions.length, 0);
        },
      );
      await t.test('clicked keywords reset selection and all-matching selection previews exact IDs', async () => {
        reset();
        await open();
        await page.click('#catalogSelectPage');
        await page.click('tbody .keyword-link');
        await page.waitForFunction(() => !document.getElementById('catalogSelectPage').disabled);
        assert.equal(await count(), 0);
        await selectMatching();
        await action();
        await modal();
        assert.equal(previews.at(-1).scope, 'selected');
        assert.deepEqual(
          previews.at(-1).ids,
          [...rows.values()].filter((row) => row.keywords.includes('Binary Trees')).map((row) => row.id),
        );
        assert.match(
          await page.$eval('#catalogBulkCriteria', (node) => node.textContent),
          /Clicked keyword: Binary Trees/,
        );
        assert.match(await page.$eval('#catalogDeleteTitle', (node) => node.textContent), /31 records/);
        await close();
        assert.equal(executions.length, 0);
      });
      await t.test(
        'text completeness requires explicit verification, then all matching uses the verified IDs',
        async () => {
          reset();
          await open('/catalog?query=Traversal');
          assert.equal(await page.$eval('#catalogSelectMatching', (node) => node.disabled), true);
          assert.equal(await page.$eval('#catalogBulkDelete', (node) => node.disabled), true);
          await page.click('.catalog-select-record');
          await page.click('#catalogVerifyMatching');
          await page.waitForFunction(() => !document.getElementById('catalogSelectMatching').disabled);
          await selectMatching();
          assert.equal(await count(), 61);
          await action();
          await modal();
          assert.equal(previews.length, 2, 'verify completeness, then preview only the explicitly selected IDs');
          assert.equal(previews[0].scope, 'matching');
          assert.equal(previews[1].scope, 'selected');
          assert.equal(previews[1].ids.length, 61);
          assert.match(await page.$eval('#catalogBulkCriteria', (node) => node.textContent), /Search: “Traversal”/);
          await close();
        },
      );
      await t.test('a truncated text scope stays disabled and explains the server refusal', async () => {
        reset();
        ceiling = 40;
        await open('/catalog?query=Traversal');
        await page.click('.catalog-select-record');
        await page.click('#catalogVerifyMatching');
        await feedback('Deletion preview unavailable');
        assert.equal(await page.$eval('#catalogSelectMatching', (node) => node.disabled), true);
        assert.match(await page.$eval('#catalogMatchingExplanation', (node) => node.textContent), /ceiling/);
        assert.equal(executions.length, 0);
      });
      await t.test('stale previews and search responses cannot restore selections or open confirmations', async () => {
        reset();
        await open();
        await page.click('.catalog-select-record');
        holdPreview = true;
        await action();
        await page.waitForFunction(() => document.getElementById('catalogBulkDelete').disabled);
        await filter('tools', 'OpenDSA');
        assert.equal(await count(), 0);
        assert.ok(heldPreview);
        await heldPreview();
        await page.waitForNetworkIdle({ idleTime: 100 });
        assert.equal(await page.$('#catalogDeleteModal.show'), null);
        holdPreview = false;
        holdTerms = 'Traversal';
        await page.$eval('#query', (node) => {
          node.value = 'Traversal';
          node.dispatchEvent(new Event('input', { bubbles: true }));
        });
        for (let attempt = 0; !heldSearch && attempt < 100; attempt++)
          await new Promise((done) => setTimeout(done, 10));
        assert.ok(heldSearch);
        await page.$eval('#query', (node) => {
          node.value = '';
          node.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await page.waitForFunction(() => !document.getElementById('catalogSelectPage').disabled);
        await heldSearch();
        await page.waitForNetworkIdle({ idleTime: 100 });
        assert.equal(await page.$eval('#query', (node) => node.value), '');
        assert.equal(await count(), 0);
      });
      await t.test(
        'selected preview shows the actual count, cancellation restores focus and selecting does not execute',
        async () => {
          reset();
          await open('/catalog?tools=OpenDSA');
          await page.click('#catalogSelectPage');
          await action();
          await modal();
          assert.match(await page.$eval('#catalogDeleteTitle', (node) => node.textContent), /25 records/);
          assert.match(await page.$eval('#catalogBulkCriteria', (node) => node.textContent), /Tools: OpenDSA/);
          assert.equal(
            await page.$eval('#catalogDeleteConfirm', (node) => node.classList.contains('btn-danger')),
            true,
          );
          await close();
          assert.equal(await page.evaluate(() => document.activeElement.id), 'catalogBulkDelete');
          assert.equal(executions.length, 0);
          assert.equal(await count(), 25);
        },
      );
      await t.test('clearing filters and selecting everything requires the exact typed acknowledgement', async () => {
        reset();
        await open('/catalog?tools=OpenDSA');
        await selectMatching();
        assert.equal(await count(), 42);
        await filter('tools', 'OpenDSA');
        assert.equal(await count(), 0);
        await selectMatching();
        assert.equal(await count(), 62);
        await action();
        await modal();
        assert.deepEqual(previews[0], { scope: 'selected', ids: seed.map((row) => row.id) });
        assert.match(await page.$eval('#catalogDeleteTitle', (node) => node.textContent), /62 records/);
        assert.equal(await page.$eval('#catalogDeleteConfirm', (node) => node.disabled), true);
        await page.type('#catalogBulkAcknowledgementInput', 'delete slc item catalog');
        assert.equal(await page.$eval('#catalogDeleteConfirm', (node) => node.disabled), true);
        await page.$eval('#catalogBulkAcknowledgementInput', (node) => {
          node.value = 'DELETE SLC ITEM CATALOG';
          node.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await executeAndWait();
        await feedback('Records deleted successfully');
        assert.equal(rows.size, 0);
        assert.equal(executions[0].acknowledgement, 'DELETE SLC ITEM CATALOG');
        assert.equal(new URL(page.url()).searchParams.has('tools'), false);
        assert.equal(await count(), 0);
        assert.equal(await page.$$eval('[data-filter-option="tools"]:checked', (nodes) => nodes.length), 0);
      });
      await t.test('preview blockers, authorization, limits and invalid counts never enable execution', async () => {
        for (const mode of ['blockers', 'unauthorized', 'limit', 'invalid-count', 'changed-ids']) {
          reset();
          previewMode = mode;
          await open();
          await page.click('.catalog-select-record');
          await action();
          await feedback('Deletion preview unavailable');
          assert.equal(await page.$('#catalogDeleteModal.show'), null);
          assert.equal(executions.length, 0);
          if (mode === 'blockers')
            assert.match(
              await page.$eval('#catalogDeleteFeedbackMessage', (node) => node.textContent),
              /validation history: 1/,
            );
        }
      });
      await t.test('client-expired confirmations require a new preview and never submit automatically', async () => {
        reset();
        lifetime = 650;
        await open();
        await page.click('.catalog-select-record');
        await action();
        await modal();
        await page.waitForFunction(() => document.getElementById('catalogDeleteConfirm').disabled);
        assert.match(await page.$eval('#catalogBulkConfirmationStatus', (node) => node.textContent), /expired/);
        assert.equal(executions.length, 0);
        await close();
      });
      await t.test(
        'expired or changed backend confirmations do not create or execute a replacement preview',
        async () => {
          for (const mode of ['expired', 'conflict']) {
            reset();
            executeMode = mode;
            await open();
            await page.click('.catalog-select-record');
            await action();
            await modal();
            await executeAndWait();
            await feedback('Deletion was not completed');
            assert.equal(previews.length, 1);
            assert.equal(executions.length, 1);
            assert.equal(rows.size, 62);
          }
        },
      );
      await t.test(
        'successful deletion prevents double submits, refreshes filters and clamps the last page',
        async () => {
          reset();
          await open('/catalog?page=3');
          await page.click('#catalogSelectPage');
          await action();
          await modal();
          holdExecution = true;
          await page.click('#catalogDeleteConfirm');
          await page.$eval('#catalogDeleteConfirm', (node) =>
            node.dispatchEvent(new Event('click', { bubbles: true })),
          );
          await page.waitForFunction(
            () => document.getElementById('catalogDeleteConfirm').getAttribute('aria-busy') === 'true',
          );
          assert.equal(await page.$eval('#catalogDeleteCancel', (node) => node.disabled), true);
          assert.ok(heldExecution);
          heldExecution();
          await page.waitForSelector('#catalogDeleteModal.show', { hidden: true });
          await feedback('Records deleted successfully');
          assert.equal(executions.length, 1);
          assert.equal(rows.size, 50);
          assert.match(await page.$eval('#recordCount', (node) => node.textContent), /26–50 of 50/);
          assert.match(await page.$eval('#catalogDeleteFeedbackMessage', (node) => node.textContent), /12 records/);
          assert.equal(await count(), 0);
          assert.equal(individualRequests.length, 0);
          assert.equal(await page.$$eval('[data-filter-option="tools"]', (nodes) => nodes.length), 2);
        },
      );
      await t.test(
        'partial success suppresses stale hits and recovery rotates tokens without deleting again',
        async () => {
          reset();
          executeMode = 'partial';
          await open('/catalog?query=Traversal');
          await page.click('#catalogSelectPage');
          await action();
          await modal();
          await executeAndWait();
          await feedback('Records deleted; search cleanup unconfirmed');
          assert.equal(rows.size, 37);
          assert.equal(await count(), 0);
          assert.equal(
            await page.$$eval('.catalog-select-record', (nodes) =>
              nodes.some((node) => Number(node.dataset.recordId) === 1),
            ),
            false,
          );
          assert.equal(await page.$eval('#catalogSearchRecovery', (node) => node.hidden), false);
          recoveryMode = 'failed';
          await page.click('#catalogRetrySearchCleanup');
          await feedback('Search cleanup still unconfirmed');
          assert.equal(recoveries.length, 1);
          const first = recoveries[0].recoveryToken;
          recoveryMode = 'success';
          await page.click('#catalogRetrySearchCleanup');
          await feedback('Search cleanup confirmed');
          assert.equal(recoveries.length, 2);
          assert.notEqual(recoveries[1].recoveryToken, first);
          assert.deepEqual(Object.keys(recoveries[1]), ['recoveryToken']);
          assert.equal(executions.length, 1);
          assert.equal(rows.size, 37);
        },
      );
      await t.test('matching execution preserves active filters and refreshes available filter values', async () => {
        reset();
        await open('/catalog?tools=CodeCheck');
        await selectMatching();
        await action();
        await modal();
        assert.match(await page.$eval('#catalogDeleteTitle', (node) => node.textContent), /20 records/);
        await executeAndWait();
        await feedback('Records deleted successfully');
        assert.equal(rows.size, 42);
        assert.equal(previews[0].scope, 'selected');
        assert.deepEqual(
          previews[0].ids,
          seed.slice(42).map((row) => row.id),
        );
        assert.deepEqual(Object.keys(executions[0]), ['confirmationToken']);
        assert.equal(await page.$eval('[data-filter-option="tools"][value="CodeCheck"]', (node) => node.checked), true);
        assert.equal(await page.$('[data-filter-option="natural_language"][value="Spanish"]'), null);
        assert.equal(await page.$eval('#recordCount', (node) => node.textContent), 'Showing 0–0 of 0 results');
        await filter('tools', 'CodeCheck');
        assert.match(await page.$eval('#recordCount', (node) => node.textContent), /of 42/);
      });
      await t.test('newly appearing records are not selected and page deselection retains off-page IDs', async () => {
        reset();
        await open();
        await selectMatching();
        rows.set(63, { ...clone(seed[0]), id: 63, persistentID: 'urn:fixture:63' });
        await page.$eval('#searchForm', (node) =>
          node.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
        );
        await page.waitForFunction(() => document.getElementById('recordCount').textContent.includes('of 63'));
        assert.equal(await count(), 62);
        assert.equal(await page.$eval('#catalogSelectMatching', (node) => node.indeterminate), true);
        await page.click('#catalogSelectPage');
        assert.equal(await count(), 37);
        assert.equal(await page.$eval('#catalogSelectPage', (node) => node.checked), false);
        assert.equal(executions.length, 0);
      });
      await t.test('changing criteria invalidates an open confirmation without executing it', async () => {
        reset();
        await open();
        await page.click('.catalog-select-record');
        await action();
        await modal();
        await page.$eval('#query', (node) => {
          node.value = 'Traversal';
          node.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await page.waitForSelector('#catalogDeleteModal.show', { hidden: true });
        await page.waitForFunction(() => !document.getElementById('catalogSelectPage').disabled);
        assert.equal(await count(), 0);
        assert.equal(executions.length, 0);
        assert.equal(previews.length, 1);
      });
      await t.test('uncertain execution refreshes read-only state and never repeats the mutation', async () => {
        reset();
        executeMode = 'network';
        await open();
        await page.click('.catalog-select-record');
        await action();
        await modal();
        await executeAndWait();
        await feedback('Deletion outcome unconfirmed');
        assert.equal(executions.length, 1);
        assert.equal(previews.length, 1);
        assert.equal(rows.size, 61);
        assert.equal(await count(), 0);
        assert.match(
          await page.$eval('#catalogDeleteFeedbackMessage', (node) => node.textContent),
          /will not be retried/,
        );
      });
      await t.test('desktop and mobile layouts preserve the approved blue selection and danger controls', async () => {
        reset();
        await open('/catalog?tools=OpenDSA');
        await selectMatching();
        await action();
        await modal();
        await close();
        await page.screenshot({ path: screenshots + '/desktop.png' });
        assert.equal(await count(), 42);
        assert.equal(
          await page.$eval('tbody tr td', (node) => getComputedStyle(node).backgroundColor),
          'rgb(234, 242, 255)',
        );
        await page.setViewport({ width: 390, height: 1000 });
        await page.select('#itemsPerPage', '10');
        await page.screenshot({ path: screenshots + '/mobile.png', fullPage: true });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.$eval('#catalogBulkDelete', (node) => node.scrollIntoView({ block: 'center' }));
        await action();
        await modal();
        await page.screenshot({ path: screenshots + '/mobile-confirmation.png' });
        const bounds = await page.$eval('#catalogDeleteModal .modal-content', (node) => ({
          left: node.getBoundingClientRect().left,
          right: node.getBoundingClientRect().right,
        }));
        assert.ok(bounds.left >= 0 && bounds.right <= 390);
        await close();
      });
      assert.deepEqual(errors, []);
    } finally {
      if (browser) await browser.close();
      await new Promise((done) => server.close(done));
      AppDataSource.getRepository = original.repository;
      AppDataSource.initialize = original.initialize;
      AppDataSource.createQueryRunner = original.runner;
      meilisearchService.index = original.index;
      meilisearchService.client = original.client;
    }
  },
);
