import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { once } from 'node:events';
import express from 'express';
import puppeteer from 'puppeteer';
import { catalogRenderHelpers } from '../src/utils/catalogRendering.ts';

const executablePath = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const cache = resolve('node_modules/.cache/usage-dashboard');
const screenshotDirectory = '/tmp/splice-phase2a-screenshots';
const catalogs = [
  {
    key: 'tools',
    path: '/toolcatalog',
    name: 'Tools Catalog',
    view: 'toolcatalog',
    ack: 'DELETE TOOLS CATALOG',
    usage: 'TOOL',
  },
  {
    key: 'datasets',
    path: '/datasetcatalog',
    name: 'Dataset Catalog',
    view: 'datasetcatalog',
    ack: 'DELETE DATASET CATALOG',
    usage: 'DATASET',
  },
];
const fixture = (id) => ({
  id,
  platform_name: ['OpenDSA', 'JSAV', 'CodeWorkout'][id - 41],
  title: ['Computing education study', 'Programming activity dataset', 'Student learning dataset'][id - 41],
  description: 'A computing education resource with openly available materials for research and teaching.',
  url: '/resource',
  resource_url: '/resource',
  license: 'MIT',
  interface: 'LTI',
  publisher: 'SPLICE community',
  data_collection_end_date: '2023',
  data_standard: 'CSV',
  lti_consumer_key: 'NEVER-EXPOSE-FIXTURE-KEY',
  lti_secret: 'NEVER-EXPOSE-FIXTURE-SECRET',
});

test(
  'Tools and Dataset administration reuse SLC controls and enforce deletion contracts in Chrome',
  {
    skip:
      !existsSync(executablePath) || !existsSync(cache + '/bootstrap.min.css')
        ? 'Requires Chrome and cached Bootstrap assets'
        : false,
    timeout: 120000,
  },
  async (t) => {
    // All data, mutation outcomes, and refreshes are isolated fixtures. No real app or database.
    let records, mode, attempts, loads, usage, releasePreview, releaseMutation;
    function reset() {
      records = new Map(catalogs.map((catalog) => [catalog.key, [41, 42, 43].map(fixture)]));
      mode = 'success';
      releasePreview = null;
      releaseMutation = null;
      attempts = [];
      loads = [];
      usage = [];
    }
    reset();
    const app = express();
    Object.assign(app.locals, catalogRenderHelpers);
    app.set('views', resolve('src/views'));
    app.set('view engine', 'ejs');
    app.use(express.json());
    app.use((req, res, next) => {
      const role = req.get('x-fixture-role') || 'admin';
      Object.assign(res.locals, {
        user: role === 'guest' ? null : { nickname: role },
        isAdmin: role === 'admin',
        showLoginButton: role === 'guest',
      });
      next();
    });
    for (const catalog of catalogs) {
      app.get(catalog.path, (req, res) => {
        loads.push(catalog.key);
        if (mode === 'refresh-error') return res.sendStatus(503);
        res.set('Cache-Control', 'no-store').render('pages/' + catalog.view, {
          title: catalog.name,
          toolsCatalog: records.get(catalog.key),
          datasets: records.get(catalog.key),
        });
      });
      app.get(catalog.path + '/item/:id', (req, res) => res.send('Fixture detail ' + req.params.id));
      app.post(catalog.path + '/bulk-delete/preview', (req, res) => {
        attempts.push({
          catalog: catalog.key,
          operation: 'preview',
          body: req.body,
          csrf: req.get('x-splice-csrf'),
          type: req.get('content-type'),
        });
        const ids = [...req.body.ids].sort((a, b) => a - b);
        const plan = {
          success: true,
          catalog: catalog.name,
          scope: 'selected',
          ids,
          count: ids.length,
          canExecute: true,
          confirmationToken: 'a'.repeat(43),
          expiresAt: new Date(Date.now() + (mode === 'expiry' ? 180 : 300000)).toISOString(),
          requiredAcknowledgement: ids.length === records.get(catalog.key).length ? catalog.ack : null,
        };
        const invalid = {
          'wrong-catalog': { catalog: 'Other Catalog' },
          'wrong-ids': { ids: [99] },
          'duplicate-ids': { ids: [41, 41] },
          'wrong-count': { count: 99 },
          'cannot-execute': { canExecute: false },
          'wrong-token': { confirmationToken: 'invalid' },
          expired: { expiresAt: new Date(0).toISOString() },
          'wrong-ack': { requiredAcknowledgement: 'DELETE OTHER CATALOG' },
          'bad-date': { expiresAt: 'not a date' },
        };
        const respond = () => res.json({ ...plan, ...(invalid[mode] || {}) });
        if (mode === 'hold-preview') releasePreview = respond;
        else respond();
      });
      app.post(catalog.path + '/bulk-delete/execute', (req, res) => {
        attempts.push({
          catalog: catalog.key,
          operation: 'execute',
          body: req.body,
          csrf: req.get('x-splice-csrf'),
          type: req.get('content-type'),
        });
        const ids = attempts.filter((a) => a.catalog === catalog.key && a.operation === 'preview').at(-1).body.ids;
        mutate(catalog, ids, res);
      });
      app.post(catalog.path + '/:id', (req, res) => {
        attempts.push({
          catalog: catalog.key,
          operation: 'individual',
          body: req.body,
          id: Number(req.params.id),
          csrf: req.get('x-splice-csrf'),
          type: req.get('content-type'),
        });
        mutate(catalog, [Number(req.params.id)], res);
      });
    }
    function mutate(catalog, ids, res) {
      const respond = () => {
        if (mode === 'conflict')
          return res.status(409).json({ success: false, message: 'Confirmed records changed. Create a new preview.' });
        if (mode === 'error')
          return res.status(500).json({ success: false, message: 'Deletion could not be confirmed.' });
        if (mode === 'mismatch')
          return res.json({ success: true, deleted: true, id: 99, catalog: 'Other Catalog', ids: [99], count: 1 });
        records.set(
          catalog.key,
          records.get(catalog.key).filter((row) => !ids.includes(row.id)),
        );
        if (mode === 'network') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.flushHeaders();
          res.write('{');
          setTimeout(() => res.destroy(), 100);
          return;
        }
        res.json({ success: true, deleted: true, id: ids[0], catalog: catalog.name, ids, count: ids.length });
      };
      if (mode === 'hold-mutation') releaseMutation = respond;
      else respond();
    }
    app.post('/usage/:event', (req, res) => {
      usage.push({ event: req.params.event, body: req.body });
      res.sendStatus(201);
    });
    app.get('/favicon.ico', (req, res) => res.sendStatus(204));
    app.get('/resource', (req, res) => res.send('Fixture resource'));
    app.use(express.static(resolve('src/public')));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    let browser;
    try {
      browser = await puppeteer.launch({ executablePath, headless: true });
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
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
      const wait = (predicate, ...args) => page.waitForFunction(predicate, { timeout: 5000 }, ...args);
      const checked = () => page.$$eval('.catalog-select-record:checked', (nodes) => nodes.length);
      async function open(catalog, role = 'admin', width = 1440) {
        await page.setExtraHTTPHeaders({ 'x-fixture-role': role });
        await page.setViewport({ width, height: 950 });
        await page.goto(base + catalog.path, { waitUntil: 'load' });
        if (role === 'admin' && records.get(catalog.key).length)
          await wait(() => !document.getElementById('catalogSelectPage').disabled);
      }
      async function rowDelete() {
        await page.click('tbody .catalog-row-actions-toggle');
        await page.click('tbody .dropdown-menu.show .catalog-row-delete');
        await wait(() => document.getElementById('catalogDeleteModal').classList.contains('show'));
        await wait(() => document.activeElement.id === 'catalogDeleteCancel');
      }
      async function cancel() {
        await page.click('#catalogDeleteCancel');
        await wait(() => !document.getElementById('catalogDeleteModal').classList.contains('show'));
        await wait(() => !document.querySelector('.modal-backdrop'));
      }
      async function select(ids) {
        for (const id of ids) await page.click(`.catalog-select-record[data-record-id="${id}"]`);
      }
      async function preview() {
        await page.click('#catalogBulkDelete');
        await wait(() => document.getElementById('catalogBulkConfirmationStatus').textContent.includes('verified'));
      }
      async function refreshed(expected) {
        await wait(
          (n) =>
            document.querySelectorAll('tbody .catalog-select-record').length === n &&
            !document.getElementById('catalogSelectPage').disabled === n > 0,
          expected,
        );
        await wait(() => !document.querySelector('.modal-backdrop'));
      }
      mkdirSync(screenshotDirectory, { recursive: true });
      for (const catalog of catalogs) {
        await t.test(
          `${catalog.name}: admin-only controls, preserved columns, safe rendering and empty state`,
          async () => {
            reset();
            for (const role of ['guest', 'member']) {
              await open(catalog, role);
              assert.equal(await page.$('#catalogBulkDelete'), null);
              assert.equal(await page.$('.catalog-select-record'), null);
              assert.equal(await page.$('.catalog-row-actions-toggle'), null);
              assert.equal(await page.$('#catalogAdminConfig'), null);
              assert.equal(await page.$('#catalogDeleteModal'), null);
            }
            records.get(catalog.key)[0].description = '<img src=x onerror=window.catalogXSS=1>';
            records.get(catalog.key)[0].url = records.get(catalog.key)[0].resource_url =
              'javascript:window.catalogXSS=2';
            records.get(catalog.key)[0].title = records.get(catalog.key)[0].platform_name =
              '</script><script>window.catalogXSS=3</script>';
            await open(catalog);
            assert.equal(await page.evaluate(() => window.catalogXSS), undefined);
            assert.equal(await page.$('tbody img'), null);
            assert.doesNotMatch(await page.content(), /NEVER-EXPOSE-FIXTURE|javascript:window.catalogXSS/);
            assert.equal(await page.$('tbody tr:first-child a[target]'), null);
            assert.equal((await page.$('thead th:first-child .form-check-input')) !== null, true);
            assert.equal(
              (await page.$('tbody tr:first-child td:last-child .catalog-row-actions-toggle')) !== null,
              true,
            );
            await page.click('tbody .short-description');
            assert.match(await page.$eval('#fullDescription', (node) => node.textContent), /<img/);
            await page.click('#descriptionModal .close');
            records.set(catalog.key, []);
            await open(catalog);
            assert.equal(await page.$eval('#catalogSelectPage', (node) => node.disabled), true);
            assert.equal(await page.$eval('#catalogBulkDelete', (node) => node.disabled), true);
          },
        );
        await t.test(`${catalog.name}: selection count, indeterminate state, select-all and clear`, async () => {
          reset();
          await open(catalog);
          assert.equal(await page.$eval('#catalogBulkDelete', (node) => node.disabled), true);
          await select([41]);
          assert.equal(await checked(), 1);
          assert.equal(await page.$eval('#catalogSelectPage', (node) => node.indeterminate), true);
          assert.equal(await page.$eval('#catalogBulkDeleteLabel', (node) => node.textContent), 'Delete records (1)');
          await page.click('#catalogSelectPage');
          assert.equal(await checked(), 3);
          assert.equal(await page.$eval('#catalogSelectPage', (node) => node.indeterminate), false);
          await page.click('#catalogClearSelection');
          assert.equal(await checked(), 0);
          assert.equal(await page.$eval('#catalogSelectionBar', (node) => node.hidden), true);
          assert.deepEqual(attempts, []);
          assert.deepEqual(usage, []);
        });
        await t.test(
          `${catalog.name}: View and Delete menus, cancellation, keyboard focus and individual deletion`,
          async () => {
            reset();
            await open(catalog);
            await rowDelete();
            assert.equal(
              await page.$eval('#catalogDeleteTitle', (node) => node.textContent),
              catalog.key === 'tools' ? 'OpenDSA' : 'Computing education study',
            );
            await page.keyboard.press('Tab');
            assert.equal(
              await page.evaluate(() => document.getElementById('catalogDeleteModal').contains(document.activeElement)),
              true,
            );
            await page.keyboard.press('Escape');
            await wait(() => !document.querySelector('.modal-backdrop'));
            assert.equal(
              await page.evaluate(() => document.activeElement.classList.contains('catalog-row-actions-toggle')),
              true,
            );
            assert.deepEqual(attempts, []);
            await page.click('tbody .catalog-row-actions-toggle');
            assert.deepEqual(
              await page.$$eval('tbody .dropdown-menu.show .dropdown-item', (nodes) =>
                nodes.map((node) => node.textContent.trim()),
              ),
              ['View', 'Edit', 'Delete'],
            );
            assert.equal(
              await page.$eval('tbody .catalog-row-view', (node) => new URL(node.href).pathname),
              catalog.path + '/item/41',
            );
            await page.click('tbody .dropdown-menu.show .catalog-row-delete');
            await wait(() => document.activeElement.id === 'catalogDeleteCancel');
            await page.click('#catalogDeleteConfirm');
            await refreshed(2);
            assert.equal(
              await page.evaluate(() => document.activeElement.classList.contains('catalog-table-scroll')),
              true,
              'Focus returns to usable results after the deleted row is removed',
            );
            assert.equal(attempts[0].csrf, '1');
            assert.match(attempts[0].type, /application\/json/);
            assert.equal(attempts[0].catalog, catalog.key);
            assert.equal(attempts[0].id, 41);
            assert.equal(loads.filter((key) => key === catalog.key).length, 2);
            assert.deepEqual(usage, []);
            assert.equal(records.get(catalogs.find((other) => other !== catalog).key).length, 3);
            await page.click('tbody .short-description');
            assert.match(await page.$eval('#fullDescription', (node) => node.textContent), /computing education/);
          },
        );
        await t.test(
          `${catalog.name}: partial and full-catalog confirmations use exact server acknowledgements`,
          async () => {
            reset();
            await open(catalog);
            await select([41, 42]);
            await preview();
            assert.deepEqual(attempts[0].body, { scope: 'selected', ids: [41, 42] });
            assert.equal(await page.$eval('#catalogSelectPage', (node) => node.disabled), true);
            assert.equal(await page.$eval('#catalogDeleteConfirm', (node) => node.disabled), false);
            await page.click('#catalogDeleteConfirm');
            await refreshed(1);
            assert.deepEqual(attempts[1].body, { confirmationToken: 'a'.repeat(43) });
            reset();
            await open(catalog);
            await page.click('#catalogSelectPage');
            await preview();
            assert.equal(
              await page.$eval('#catalogBulkAcknowledgement strong', (node) => node.textContent),
              catalog.ack,
            );
            assert.equal(await page.$eval('#catalogDeleteConfirm', (node) => node.disabled), true);
            await page.type('#catalogBulkAcknowledgementInput', catalog.ack.toLowerCase());
            assert.equal(await page.$eval('#catalogDeleteConfirm', (node) => node.disabled), true);
            await page.$eval(
              '#catalogBulkAcknowledgementInput',
              (node, ack) => {
                node.value = ack;
                node.dispatchEvent(new Event('input', { bubbles: true }));
              },
              catalog.ack,
            );
            await page.click('#catalogDeleteConfirm');
            await refreshed(0);
            assert.equal(attempts[1].body.acknowledgement, catalog.ack);
          },
        );
        await t.test(
          `${catalog.name}: compact confirmation details support single, partial, full and large selections`,
          async () => {
            reset();
            await open(catalog);
            await rowDelete();
            assert.equal(await page.$eval('#catalogDeleteButtonLabel', (node) => node.textContent), 'Delete 1 record');
            assert.equal(await page.$eval('#catalogSelectedRecords', (node) => node.open), false);
            assert.match(await page.$eval('#catalogSelectedRecordsList', (node) => node.textContent), /ID: 41/);
            await cancel();
            await select([41, 42]);
            await preview();
            assert.equal(
              await page.$eval('#catalogSelectedRecordsLabel', (node) => node.textContent),
              'View selected records (2)',
            );
            assert.equal(await page.$eval('#catalogDeleteButtonLabel', (node) => node.textContent), 'Delete 2 records');
            assert.equal(
              await page.$eval('#catalogBulkConfirmationStatus', (node) => node.textContent),
              'Selection verified.',
            );
            assert.equal(await page.$eval('#catalogBulkAcknowledgement', (node) => node.hidden), true);
            await cancel();
            for (const width of [1440, 390]) {
              reset();
              records.set(
                catalog.key,
                Array.from({ length: 5000 }, (_, index) => ({
                  ...fixture(41),
                  id: 41 + index,
                  title:
                    index === 0 ? null : index === 1 ? '<img src=x onerror=window.modalXSS=1>' : `Dataset ${index}`,
                  platform_name:
                    index === 0 ? null : index === 1 ? '<img src=x onerror=window.modalXSS=1>' : `Tool ${index}`,
                })),
              );
              await open(catalog, 'admin', width);
              await page.click('#catalogSelectPage');
              await page.click('#catalogSelectMatching');
              await preview();
              assert.equal(await page.$eval('#catalogSelectedRecords', (node) => node.open), false);
              assert.equal(
                await page.$eval('#catalogSelectedRecordsLabel', (node) => node.textContent),
                'View selected records (5000)',
              );
              assert.equal(
                await page.$eval('#catalogDeleteButtonLabel', (node) => node.textContent),
                'Delete 5000 records',
              );
              assert.equal(await page.$$eval('#catalogSelectedRecordsList li', (nodes) => nodes.length), 5000);
              assert.equal(await page.$eval('#catalogSelectedRecordsList li', (node) => node.textContent), 'ID: 41');
              assert.equal(await page.$('#catalogSelectedRecordsList img'), null);
              assert.equal(await page.evaluate(() => window.modalXSS), undefined);
              assert.equal(
                await page.$eval('#catalogBulkAcknowledgement .alert-warning', (node) => node.getAttribute('role')),
                'alert',
              );
              assert.equal(await page.$eval('#catalogDeleteConfirm', (node) => node.disabled), true);
              await page.focus('#catalogSelectedRecordsLabel');
              await page.keyboard.press('Enter');
              assert.equal(await page.$eval('#catalogSelectedRecords', (node) => node.open), true);
              const scroll = await page.$eval('#catalogSelectedRecords [role="region"]', (node) => ({
                height: node.clientHeight,
                total: node.scrollHeight,
              }));
              assert.ok(scroll.height <= 200 && scroll.total > scroll.height);
              await page.focus('#catalogSelectedRecords [role="region"]');
              await page.keyboard.press('End');
              await wait(() => document.querySelector('#catalogSelectedRecords [role="region"]').scrollTop > 0);
              assert.equal(
                await page.evaluate(() =>
                  document.getElementById('catalogDeleteModal').contains(document.activeElement),
                ),
                true,
              );
              assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
              await page.focus('#catalogSelectedRecordsLabel');
              await page.keyboard.press('Space');
              assert.equal(await page.$eval('#catalogSelectedRecords', (node) => node.open), false);
              await page.screenshot({
                path: `${screenshotDirectory}/${catalog.key}-compact-${width}.png`,
                fullPage: false,
              });
              await cancel();
              await preview();
              assert.equal(await page.$eval('#catalogSelectedRecords', (node) => node.open), false);
              assert.equal(await page.$eval('#catalogBulkAcknowledgementInput', (node) => node.value), '');
              await cancel();
              assert.equal(attempts.filter((attempt) => attempt.operation === 'execute').length, 0);
              assert.equal(attempts[0].body.ids.length, 5000);
            }
          },
        );
        await t.test(`${catalog.name}: inconsistent and expired previews fail closed`, async () => {
          for (const invalid of [
            'wrong-catalog',
            'wrong-ids',
            'duplicate-ids',
            'wrong-count',
            'cannot-execute',
            'wrong-token',
            'expired',
            'wrong-ack',
            'bad-date',
          ]) {
            reset();
            await open(catalog);
            mode = invalid;
            await select([41, 42]);
            await page.click('#catalogBulkDelete');
            await wait(() => document.getElementById('catalogBulkScopeSummary').textContent.includes('unavailable'));
            assert.equal(await page.$eval('#catalogDeleteConfirm', (node) => node.disabled), true, invalid);
            assert.equal(attempts.filter((a) => a.operation === 'execute').length, 0);
            await cancel();
          }
          reset();
          await open(catalog);
          mode = 'expiry';
          await select([41]);
          await preview();
          await wait(() => document.getElementById('catalogBulkConfirmationStatus').textContent.includes('expired'));
          assert.equal(await page.$eval('#catalogDeleteConfirm', (node) => node.disabled), true);
          assert.equal(attempts.length, 1);
        });
        await t.test(`${catalog.name}: changing selection or cancelling a delayed preview invalidates it`, async () => {
          reset();
          await open(catalog);
          mode = 'hold-preview';
          await select([41]);
          await page.click('#catalogBulkDelete');
          await wait(() => document.activeElement.id === 'catalogDeleteCancel');
          for (let i = 0; i < 100 && !releasePreview; i++) await new Promise((resolve) => setTimeout(resolve, 10));
          await page.$eval('.catalog-select-record[data-record-id="42"]', (node) => {
            node.checked = true;
            node.dispatchEvent(new Event('change', { bubbles: true }));
          });
          await wait(() => !document.querySelector('.modal-backdrop'));
          releasePreview();
          assert.equal(await checked(), 2);
          assert.equal(attempts.length, 1);
          mode = 'success';
          await preview();
          assert.equal(attempts.length, 2);
          await cancel();
          assert.equal(attempts.filter((a) => a.operation === 'execute').length, 0);
        });
        await t.test(`${catalog.name}: held submission prevents duplicate POSTs and modal dismissal`, async () => {
          reset();
          await open(catalog);
          await rowDelete();
          mode = 'hold-mutation';
          await page.click('#catalogDeleteConfirm');
          await wait(() => document.getElementById('catalogDeleteConfirm').disabled);
          await page.evaluate(() =>
            document.getElementById('catalogDeleteConfirm').dispatchEvent(new MouseEvent('click', { bubbles: true })),
          );
          await page.keyboard.press('Escape');
          assert.equal(await page.$eval('#catalogDeleteModal', (node) => node.classList.contains('show')), true);
          assert.equal(await page.$eval('#catalogDeleteCancel', (node) => node.disabled), true);
          await wait(() => document.getElementById('catalogDeleteSpinner').hidden === false);
          // Wait for the fixture server to receive the request before releasing it.
          for (let i = 0; i < 100 && !releaseMutation; i++) await new Promise((resolve) => setTimeout(resolve, 10));
          assert.equal(attempts.length, 1);
          mode = 'success';
          releaseMutation();
          await refreshed(2);
        });
        await t.test(
          `${catalog.name}: errors, confirmation conflicts and uncertain network outcomes refresh without replay`,
          async () => {
            for (const outcome of ['error', 'conflict', 'network', 'mismatch']) {
              reset();
              await open(catalog);
              await select([41]);
              await preview();
              mode = outcome;
              await page.click('#catalogDeleteConfirm');
              await refreshed(outcome === 'network' ? 2 : 3);
              assert.equal(attempts.filter((a) => a.operation === 'execute').length, 1, outcome);
              assert.equal(await checked(), 0);
              assert.equal(await page.$eval('#catalogDeleteToast', (node) => node.getAttribute('role')), 'alert');
              if (outcome === 'conflict')
                assert.match(
                  await page.$eval('#catalogDeleteFeedbackMessage', (node) => node.textContent),
                  /fresh preview/,
                );
            }
            for (const outcome of ['error', 'network']) {
              reset();
              await open(catalog);
              await rowDelete();
              mode = outcome;
              await page.click('#catalogDeleteConfirm');
              await refreshed(outcome === 'network' ? 2 : 3);
              assert.equal(attempts.filter((a) => a.operation === 'individual').length, 1);
              assert.equal(await page.$eval('#catalogDeleteToast', (node) => node.getAttribute('role')), 'alert');
            }
            reset();
            await open(catalog);
            await rowDelete();
            mode = 'refresh-error';
            await page.click('#catalogDeleteConfirm');
            await wait(() => !document.getElementById('catalogBulkRefreshSection').hidden);
            assert.equal(await page.$eval('#catalogSelectPage', (node) => node.disabled), true);
            mode = 'success';
            await page.click('#catalogBulkRefresh');
            await refreshed(2);
            assert.equal(attempts.length, 1);
          },
        );
        await t.test(
          `${catalog.name}: desktop and small layouts, striping, resource links and screenshots`,
          async () => {
            reset();
            await open(catalog);
            const disabledAppearance = await page.$eval('#catalogBulkDelete', (node) => ({
              classes: node.className,
              opacity: getComputedStyle(node).opacity,
              background: getComputedStyle(node).backgroundColor,
            }));
            assert.equal(disabledAppearance.classes, 'btn btn-danger');
            assert.equal(disabledAppearance.opacity, '0.65');
            const stripes = await page.$$eval('tbody tr', (rows) =>
              rows
                .slice(0, 2)
                .map((row) => getComputedStyle(row.cells[0]).getPropertyValue('--bs-table-accent-bg').trim()),
            );
            assert.notEqual(stripes[0], stripes[1]);
            await page.click('tbody .catalog-row-actions-toggle');
            await page.screenshot({ path: `${screenshotDirectory}/${catalog.key}-desktop.png`, fullPage: true });
            await Promise.all([
              page.waitForNavigation({ waitUntil: 'load' }),
              page.click('tbody .dropdown-menu.show .catalog-row-view'),
            ]);
            assert.match(page.url(), new RegExp(catalog.path + '/item/41'));
            assert.equal(usage.at(-1).body.catalogType, catalog.usage);
            await open(catalog, 'admin', 390);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            assert.equal(
              await page.$eval('.catalog-table-scroll', (node) => node.scrollWidth > node.clientWidth),
              true,
            );
            if (catalog.key === 'datasets') {
              assert.equal(
                await page.$$eval('thead th', (nodes) =>
                  nodes
                    .filter((node) => node.textContent.trim() !== 'Actions')
                    .every((node) => node.scrollWidth <= node.clientWidth),
                ),
                true,
                JSON.stringify(
                  await page.$$eval('thead th', (nodes) =>
                    nodes.map((n) => [n.textContent.trim(), n.clientWidth, n.scrollWidth]),
                  ),
                ),
              );
            }
            await page.click('tbody .catalog-row-actions-toggle');
            assert.deepEqual(
              await page.$$eval('tbody .dropdown-menu.show .dropdown-item', (nodes) =>
                nodes.map((node) => node.textContent.trim()),
              ),
              ['View', 'Edit', 'Delete'],
            );
            await page.click('tbody .catalog-row-actions-toggle');
            await page.$eval('.catalog-table-scroll', (node) => {
              node.scrollLeft = 0;
            });
            await page.screenshot({ path: `${screenshotDirectory}/${catalog.key}-mobile.png`, fullPage: true });
            await select([41]);
            await preview();
            assert.equal(
              await page.$eval(
                '#catalogDeleteModal .modal-dialog',
                (node) => node.getBoundingClientRect().right <= innerWidth,
              ),
              true,
            );
            await page.screenshot({ path: `${screenshotDirectory}/${catalog.key}-confirmation.png`, fullPage: true });
            await cancel();
          },
        );
      }
      assert.deepEqual(errors, []);
      await page.close();
    } finally {
      if (browser) await browser.close();
      await new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      });
    }
  },
);
