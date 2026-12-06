import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import puppeteer from 'puppeteer';
import { catalogRenderHelpers } from '../src/utils/catalogRendering.ts';
import { filterCatalogItems, normalizeCatalogItem, parseCatalogCriteria } from '../src/utils/catalogSearch.ts';

const executablePath = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const bootstrapCache = resolve('node_modules/.cache/usage-dashboard');

test(
  'catalog delete modal preserves record identity, accessibility and result state',
  {
    skip:
      !existsSync(executablePath) || !existsSync(bootstrapCache + '/bootstrap.min.css')
        ? 'Requires Chrome and the existing Bootstrap test cache'
        : false,
    timeout: 60000,
  },
  async (t) => {
    // All deletion responses and records are fixtures. Never import the real app or database.
    const seed = Array.from({ length: 30 }, (_, index) => ({
      id: index === 0 ? 228 : index === 1 ? 227 : 1000 + index,
      title:
        index === 0
          ? 'Inorder Traversal Exercise'
          : index === 1
            ? 'Postorder Traversal Exercise'
            : `Exercise ${index} "quoted" & checked`,
      persistentID: `https://fixture.test/${index === 0 ? 'btTravInorderPRO' : index === 1 ? 'btTravPostorderPRO' : index}.html`,
      platform_name: index === 2 ? '' : 'OpenDSA',
      iframe_url: '/resource',
      description: 'Fixture exercise',
      features: [index % 2 ? 'Practice' : 'Quiz'],
      keywords: ['trees'],
    }));
    let records, mode, held, pending, originalHits, attempts, pageLoads, holdFilter, pendingFilter;
    function reset() {
      records = structuredClone(seed);
      mode = 'success';
      held = false;
      pending = null;
      originalHits = null;
      attempts = [];
      pageLoads = 0;
      holdFilter = false;
      pendingFilter = null;
    }
    reset();
    const app = express();
    Object.assign(app.locals, catalogRenderHelpers);
    app.use(express.json());
    app.set('views', resolve('src/views'));
    app.set('view engine', 'ejs');
    app.use((req, res, next) => {
      const role = req.get('x-fixture-role') || 'admin';
      Object.assign(res.locals, {
        user: role === 'anonymous' ? null : { nickname: role },
        isAdmin: role === 'admin',
        showLoginButton: role === 'anonymous',
      });
      next();
    });
    app.get('/catalog', (req, res) => {
      pageLoads++;
      res.render('pages/search', {
        title: 'Search Results',
        results: records,
        query: '',
        filterSections: [{ key: 'features', label: 'Features', type: 'flat', choices: ['Practice', 'Quiz'] }],
        selectedFilters: {},
      });
    });
    app.get('/search/results', (req, res) => {
      const respond = () =>
        res.json({
          results: filterCatalogItems(
            (originalHits || records).map(normalizeCatalogItem),
            parseCatalogCriteria(req.query),
          ),
        });
      if (holdFilter && req.query.features === 'Practice') pendingFilter = respond;
      else respond();
    });
    app.get('/catalog/item/:id', (req, res) => res.send('Item ' + req.params.id));
    app.get('/favicon.ico', (req, res) => res.sendStatus(204));
    app.post('/usage/:event', (req, res) => res.sendStatus(201));
    app.post('/catalog/:id', (req, res) => {
      const id = Number(req.params.id);
      attempts.push({ id, csrf: req.get('x-splice-csrf'), origin: req.get('origin') });
      const respond = () => {
        if (mode === 'error')
          return res
            .status(500)
            .json({ success: false, message: 'The record could not be deleted. Please try again.' });
        if (mode === 'network') return res.destroy();
        records = records.filter((item) => item.id !== id);
        if (mode === 'missing')
          return res.status(404).json({ success: false, message: 'This catalog item no longer exists.' });
        if (mode === 'partial')
          return res.status(502).json({
            success: false,
            deleted: true,
            id,
            message:
              'The item was deleted from the database, but search-index cleanup could not be confirmed. Contact an administrator before retrying.',
          });
        return res.json({ success: true, deleted: true, id, message: 'Deleted the fixture.' });
      };
      if (held) pending = respond;
      else respond();
    });
    app.use(express.static(resolve('src/public')));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    let browser;
    try {
      browser = await puppeteer.launch({ executablePath, headless: true });
      const page = await browser.newPage();
      await page.setCacheEnabled(false);
      await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
      const errors = [],
        nativeDialogs = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('dialog', async (dialog) => {
        nativeDialogs.push(dialog.message());
        await dialog.dismiss();
      });
      await page.setRequestInterception(true);
      page.on('request', (request) => {
        if (request.url().startsWith(base)) return request.continue();
        const name = request.url().includes('/css/bootstrap.min.css')
          ? 'bootstrap.min.css'
          : request.url().includes('/js/bootstrap.bundle.min.js')
            ? 'bootstrap.bundle.min.js'
            : null;
        if (name)
          return request.respond({
            status: 200,
            contentType: name.endsWith('.css') ? 'text/css' : 'application/javascript',
            headers: {
              'access-control-allow-origin': '*',
              'access-control-allow-headers': 'x-fixture-role',
              'access-control-allow-methods': 'GET, OPTIONS',
            },
            body: readFileSync(bootstrapCache + '/' + name),
          });
        return request.abort();
      });
      async function open(role = 'admin', width = 1440) {
        await page.setExtraHTTPHeaders({ 'x-fixture-role': role });
        await page.setViewport({ width, height: 950 });
        await page.goto(base + '/catalog', { waitUntil: 'load' });
        await page.waitForFunction(() => document.querySelector('#recordCount').textContent.includes('of 30'));
      }
      async function confirmForRow(index = 0) {
        const buttons = await page.$$('tbody .catalog-row-actions-toggle');
        const button = buttons[index];
        const record = await button.evaluate((e) => {
          const row = e.closest('tr'),
            del = row.querySelector('.catalog-row-delete');
          return {
            id: del.dataset.itemId,
            title: del.dataset.itemTitle,
            platform: del.dataset.itemPlatform,
            view: row.querySelector('.catalog-row-view').getAttribute('href'),
          };
        });
        const viewURL = new URL(record.view, base);
        assert.equal(viewURL.pathname, '/catalog/item/' + record.id);
        const location = new URL(page.url());
        assert.equal(viewURL.searchParams.get('returnTo'), location.pathname + location.search + location.hash);
        await button.click();
        await page.click('tbody .dropdown-menu.show .catalog-row-delete');
        await page.waitForSelector('#catalogDeleteModal.show');
        await page.waitForFunction(() => document.activeElement.id === 'catalogDeleteCancel');
        assert.equal(await page.$eval('#catalogDeleteTitle', (e) => e.textContent), record.title);
        assert.equal(await page.$eval('#catalogDeleteButtonLabel', (node) => node.textContent), 'Delete 1 record');
        assert.equal(await page.$eval('#catalogSelectedRecords', (node) => node.open), false);
        assert.equal(
          await page.$eval('#catalogSelectedRecordsList li', (node) => node.textContent),
          `${record.title} — ID: ${record.id}`,
        );
        assert.equal(await page.$eval('#catalogBulkAcknowledgement', (node) => node.hidden), true);
        assert.equal(await page.$eval('#catalogDeletePlatform', (e) => e.textContent), record.platform);
        assert.equal(await page.$eval('#catalogDeletePlatform', (e) => e.hidden), !record.platform);
        return { record, button };
      }
      async function closed() {
        await page.waitForSelector('#catalogDeleteModal.show', { hidden: true });
        await page.waitForFunction(() => !document.body.classList.contains('modal-open'));
      }
      async function feedback(heading) {
        await page.waitForSelector('#catalogDeleteToast.show');
        assert.equal(await page.$eval('#catalogDeleteFeedbackHeading', (e) => e.textContent), heading);
      }

      await t.test('public and non-admin pages contain no deletion UI', async () => {
        for (const role of ['anonymous', 'contributor']) {
          await open(role);
          assert.equal(await page.$('#catalogDeleteModal'), null);
          assert.equal(await page.$('#catalogDeleteToast'), null);
          assert.equal(await page.$('tbody .catalog-row-delete'), null);
        }
      });
      await t.test('URL filters survive initialization and clearing restores every matching page', async () => {
        reset();
        await page.goto(base + '/catalog?features=Missing', { waitUntil: 'load' });
        await page.waitForFunction(
          () => document.getElementById('recordCount').textContent === 'Showing 0–0 of 0 results',
        );
        assert.equal(await page.evaluate(() => window.currentItems.length), 0);
        await page.goto(base + '/catalog?features=Practice', { waitUntil: 'load' });
        await page.waitForFunction(() => document.getElementById('recordCount').textContent.includes('of 15'));
        await page.click('#catalogFiltersToggle');
        await page.waitForSelector('#catalogFilterDrawer.show');
        await page.waitForFunction(() => document.activeElement.id === 'catalogFilterDrawer');
        await page.$eval('input[value="Practice"]', (node) => node.closest('label').click());
        await page.click('#catalogFilterDrawer .btn-close');
        await page.waitForSelector('.offcanvas-backdrop', { hidden: true });
        await page.waitForFunction(
          () => getComputedStyle(document.getElementById('catalogFilterDrawer')).visibility === 'hidden',
        );
        await page.waitForFunction(() => document.getElementById('recordCount').textContent.includes('of 30'));
        assert.equal(await page.evaluate(() => window.currentItems.length), 30);
      });
      await t.test('an older filter request cannot replace newer catalog results', async () => {
        reset();
        await open();
        holdFilter = true;
        await page.click('#catalogFiltersToggle');
        await page.waitForSelector('#catalogFilterDrawer.show');
        await page.waitForFunction(() => document.activeElement.id === 'catalogFilterDrawer');
        await page.$eval('input[value="Practice"]', (node) => node.closest('label').click());
        await page.click('#catalogFilterDrawer .btn-close');
        await page.waitForSelector('.offcanvas-backdrop', { hidden: true });
        await page.waitForFunction(
          () => getComputedStyle(document.getElementById('catalogFilterDrawer')).visibility === 'hidden',
        );
        for (let count = 0; !pendingFilter && count < 100; count++) await delay(10);
        assert.ok(pendingFilter);
        const latest = page.waitForResponse(
          (response) =>
            response.url().startsWith(base + '/search/results?') &&
            !new URL(response.url()).searchParams.has('features'),
        );
        await page.click('#catalogFiltersToggle');
        await page.waitForSelector('#catalogFilterDrawer.show');
        await page.waitForFunction(() => document.activeElement.id === 'catalogFilterDrawer');
        await page.$eval('input[value="Practice"]', (node) => node.closest('label').click());
        await page.click('#catalogFilterDrawer .btn-close');
        await page.waitForSelector('.offcanvas-backdrop', { hidden: true });
        await page.waitForFunction(
          () => getComputedStyle(document.getElementById('catalogFilterDrawer')).visibility === 'hidden',
        );
        await latest;
        pendingFilter();
        await page.waitForNetworkIdle({ idleTime: 100 });
        assert.equal(await page.evaluate(() => window.currentItems.length), 30);
        assert.equal(await page.$eval('#recordCount', (node) => node.textContent), 'Showing 1–25 of 30 results');
      });
      await t.test('exact titles, optional platform, Cancel, Escape and focus return', async () => {
        reset();
        await open();
        for (const index of [0, 1, 2]) {
          const { button } = await confirmForRow(index);
          if (index === 1) await page.keyboard.press('Escape');
          else await page.click('#catalogDeleteCancel');
          await closed();
          assert.equal(await button.evaluate((e) => e === document.activeElement), true);
        }
        assert.deepEqual(attempts, []);
      });
      await t.test(
        'keyboard opening, focus trap and mobile modal avoid clipping and legacy modal styling',
        async () => {
          reset();
          await open('admin', 390);
          const button = await page.$('tbody .catalog-row-actions-toggle');
          await button.focus();
          await page.keyboard.press('ArrowDown');
          await page.keyboard.press('ArrowDown');
          assert.equal(await page.evaluate(() => document.activeElement.classList.contains('catalog-row-edit')), true);
          await page.keyboard.press('ArrowDown');
          assert.equal(
            await page.evaluate(() => document.activeElement.classList.contains('catalog-row-delete')),
            true,
          );
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => document.activeElement.id === 'catalogDeleteCancel');
          for (let count = 0; count < 6; count++) {
            await page.keyboard.press('Tab');
            assert.equal(
              await page.evaluate(() => document.querySelector('#catalogDeleteModal').contains(document.activeElement)),
              true,
            );
          }
          await page.keyboard.down('Shift');
          await page.keyboard.press('Tab');
          await page.keyboard.up('Shift');
          assert.equal(
            await page.evaluate(() => document.querySelector('#catalogDeleteModal').contains(document.activeElement)),
            true,
          );
          assert.equal(
            await page.$eval('#catalogDeleteCancel', (e) => {
              const r = e.getBoundingClientRect();
              return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === e;
            }),
            true,
            'buttons are above the backdrop',
          );
          const bounds = await page.$eval('#catalogDeleteModal .modal-content', (e) => {
            const r = e.getBoundingClientRect();
            return { left: r.left, right: r.right, width: r.width };
          });
          assert.ok(bounds.left >= 0 && bounds.right <= 390 && bounds.width > 300);
          await page.screenshot({ path: '/tmp/splice-delete-modal-mobile.png' });
          await page.keyboard.press('Escape');
          await closed();
          assert.deepEqual(attempts, []);
        },
      );
      await t.test(
        'one request, loading state, exact record identity and nonblocking success preserve search/filter/page',
        async () => {
          reset();
          await open();
          await page.type('#query', 'traversal');
          await page.waitForResponse((r) => r.url().includes('/search/results?terms=traversal'));
          await page.click('#catalogFiltersToggle');
          await page.waitForSelector('#catalogFilterDrawer.show');
          await page.waitForFunction(() => document.activeElement.id === 'catalogFilterDrawer');
          await page.$eval('input[value="Practice"]', (node) => node.closest('label').click());
          await page.click('#catalogFilterDrawer .btn-close');
          await page.waitForSelector('.offcanvas-backdrop', { hidden: true });
          await page.waitForFunction(
            () => getComputedStyle(document.getElementById('catalogFilterDrawer')).visibility === 'hidden',
          );
          await page.waitForFunction(() => document.getElementById('recordCount').textContent.includes('of 15'));
          await page.select('#itemsPerPage', '10');
          await page.click('[data-page-number="2"]');
          await page.waitForFunction(() => new URL(window.location.href).searchParams.get('page') === '2');
          const location = await page.evaluate(() => window.location.href),
            loads = pageLoads;
          const { record } = await confirmForRow(1);
          await page.screenshot({ path: '/tmp/splice-delete-modal-desktop.png' });
          held = true;
          await page.click('#catalogDeleteConfirm');
          await page.waitForFunction(
            () => document.querySelector('#catalogDeleteConfirm').getAttribute('aria-busy') === 'true',
          );
          assert.equal(await page.$eval('#catalogDeleteCancel', (e) => e.disabled), true);
          assert.equal(await page.$eval('#catalogDeleteSpinner', (e) => e.hidden), false);
          assert.equal(await page.$eval('#catalogDeleteButtonLabel', (e) => e.textContent), 'Deleting…');
          await page.$eval('#catalogDeleteConfirm', (e) => e.dispatchEvent(new Event('click', { bubbles: true })));
          await page.keyboard.press('Escape');
          assert.ok(await page.$('#catalogDeleteModal.show'));
          for (let count = 0; !pending && count < 50; count++) await delay(10);
          assert.equal(attempts.length, 1);
          assert.equal(attempts[0].id, Number(record.id));
          assert.equal(attempts[0].csrf, '1');
          assert.equal(attempts[0].origin, base);
          assert.equal(await page.$eval('#catalogDeleteToast', (e) => e.classList.contains('show')), false);
          pending();
          await closed();
          await feedback('Record deleted successfully');
          assert.equal(page.url(), location);
          assert.equal(pageLoads, loads, 'no page reload');
          assert.equal(await page.$eval('#query', (e) => e.value), 'traversal');
          assert.equal(await page.$eval('input[value="Practice"]', (e) => e.checked), true);
          assert.equal(await page.$eval('#itemsPerPage', (e) => e.value), '10');
          assert.equal(await page.$eval('.pagination-list .active', (e) => e.textContent), '2');
          assert.equal(await page.$eval('#recordCount', (e) => e.textContent), 'Showing 11–14 of 14 results');
          assert.equal(await page.$$eval(`tbody .catalog-row-delete[data-item-id="${record.id}"]`, (e) => e.length), 0);
          assert.equal(records.length, 29);
          assert.ok(await page.$('tbody .catalog-row-actions-toggle'));
          await page.screenshot({ path: '/tmp/splice-delete-toast-success.png' });
          await page.click('#catalogDeleteToast [data-bs-dismiss="toast"]');
          await page.waitForSelector('#catalogDeleteToast.show', { hidden: true });
        },
      );
      await t.test('database/server and connection failures show errors, keep rows and allow retry', async () => {
        for (const outcome of ['error', 'network']) {
          reset();
          await open();
          mode = outcome;
          await confirmForRow(1);
          await page.click('#catalogDeleteConfirm');
          await closed();
          await feedback('Record could not be deleted');
          assert.equal(records.length, 30);
          assert.equal(await page.$eval('#catalogDeleteToast', (e) => e.getAttribute('role')), 'alert');
          assert.equal(await page.$eval('#recordCount', (e) => e.textContent), 'Showing 1–25 of 30 results');
          assert.equal(await page.$eval('#catalogDeleteConfirm', (e) => e.disabled), false);
          if (outcome === 'error') await page.screenshot({ path: '/tmp/splice-delete-toast-error.png' });
        }
      });
      await t.test(
        'partial success is distinct and stale search hits cannot restore the removed database record',
        async () => {
          reset();
          await open();
          originalHits = structuredClone(records);
          mode = 'partial';
          const { record } = await confirmForRow(1);
          await page.click('#catalogDeleteConfirm');
          await closed();
          await feedback('Search cleanup needs attention');
          assert.match(
            await page.$eval('#catalogDeleteFeedbackMessage', (e) => e.textContent),
            /deleted from the database.*cleanup could not be confirmed/,
          );
          assert.equal(await page.$eval('#catalogDeleteToast', (e) => e.classList.contains('border-warning')), true);
          await page.type('#query', 'stale');
          await page.waitForResponse((r) => r.url().includes('/search/results?terms=stale'));
          await page.waitForFunction(
            () => document.querySelector('#recordCount').textContent === 'Showing 1–25 of 29 results',
          );
          assert.equal(await page.$$eval(`tbody .catalog-row-delete[data-item-id="${record.id}"]`, (e) => e.length), 0);
          await page.screenshot({ path: '/tmp/splice-delete-toast-partial.png' });
        },
      );
      await t.test('a record deleted elsewhere reports missing without claiming success', async () => {
        reset();
        await open();
        mode = 'missing';
        await confirmForRow();
        await page.click('#catalogDeleteConfirm');
        await closed();
        await feedback('Record could not be deleted');
        assert.match(await page.$eval('#catalogDeleteFeedbackMessage', (e) => e.textContent), /no longer exists/);
        assert.equal(await page.$eval('#recordCount', (e) => e.textContent), 'Showing 1–25 of 29 results');
      });
      assert.deepEqual(nativeDialogs, []);
      assert.deepEqual(errors, []);
    } finally {
      if (pending && held) {
        held = false;
      }
      if (browser) await browser.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  },
);
