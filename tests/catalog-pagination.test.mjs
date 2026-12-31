// Pagination scenarios sourced from 984fdce2835c45475a5f93ccb34e3de3ba25d1c8.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import puppeteer from 'puppeteer';
import { catalogRenderHelpers } from '../src/utils/catalogRendering.ts';
import { filterCatalogItems, normalizeCatalogItem, parseCatalogCriteria } from '../src/utils/catalogSearch.ts';

const executablePath = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chromeWS = process.env.CATALOG_BROWSER_WS;
const bootstrapCache = resolve('node_modules/.cache/usage-dashboard');

test(
  'catalog pagination uses local results and keeps bottom controls accessible',
  {
    skip:
      (!chromeWS && !existsSync(executablePath)) || !existsSync(bootstrapCache + '/bootstrap.min.css')
        ? 'Requires Chrome and the existing Bootstrap test cache'
        : false,
    timeout: 120000,
  },
  async (t) => {
    // Real templates and browser layout; fixture-only transport, no app or database imports.
    const records = Array.from({ length: 123 }, (_, index) => ({
      id: index + 1,
      persistentID: `urn:pagination:${index + 1}`,
      title: index >= 10 && index < 20 ? 'Tall exercise title '.repeat(15) : `Exercise ${index + 1}`,
      description: 'Fixture description',
      platform_name: 'Fixture platform',
      iframe_url: '/resource',
      features: [index === 0 ? 'Only one' : 'Practice'],
      keywords: ['Trees'],
    }));
    let requests = 0;
    const app = express();
    Object.assign(app.locals, catalogRenderHelpers);
    app.set('views', resolve('src/views'));
    app.set('view engine', 'ejs');
    app.use((req, res, next) => {
      const admin = req.get('x-fixture-role') === 'admin';
      Object.assign(res.locals, { user: admin ? { nickname: 'Fixture admin' } : null, isAdmin: admin });
      next();
    });
    app.get('/catalog', (req, res) =>
      res.render('pages/search', {
        title: 'Search Results',
        results: records,
        query: '',
        filterSections: [
          { key: 'features', label: 'Features', type: 'flat', choices: ['Only one', 'Practice', 'Missing'] },
        ],
        selectedFilters: {},
      }),
    );
    app.get('/search/results', (req, res) => {
      requests++;
      const criteria = parseCatalogCriteria(req.query);
      const results = filterCatalogItems(records.map(normalizeCatalogItem), criteria);
      res.json({ results, scope: { complete: true, count: results.length, criteria } });
    });
    app.get('/favicon.ico', (req, res) => res.sendStatus(204));
    app.post('/usage/:event', (req, res) => res.sendStatus(201));
    app.use(express.static(resolve('src/public')));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((done) => server.once('listening', done));
    const base = `http://127.0.0.1:${server.address().port}`;
    let browser;
    try {
      browser = chromeWS
        ? await puppeteer.connect({ browserWSEndpoint: chromeWS })
        : await puppeteer.launch({ executablePath, headless: true });
      const page = await browser.newPage();
      const errors = [];
      let role = 'guest';
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', async (request) => {
        if (new URL(request.url()).origin === base) {
          const headers = { ...request.headers(), 'x-fixture-role': role };
          if (!chromeWS) return request.continue({ headers });
          const response = await fetch(request.url(), {
            headers, method: request.method(), body: request.postData(), redirect: 'manual',
          });
          const responseHeaders = Object.fromEntries(response.headers);
          delete responseHeaders['content-encoding'];
          delete responseHeaders['content-length'];
          return request.respond({ status: response.status, headers: responseHeaders, body: Buffer.from(await response.arrayBuffer()) });
        }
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
      async function open({ width = 1440, mobile = false, admin = false, query = '?itemsPerPage=10' } = {}) {
        await page.setViewport({ width, height: 900, isMobile: mobile, hasTouch: mobile });
        role = admin ? 'admin' : 'guest';
        await page.goto(base + '/catalog' + query, { waitUntil: 'load' });
        await page.waitForFunction(() => document.getElementById('recordCount').textContent.includes('of 123'));
        assert.equal(
          await page.evaluate(() => getComputedStyle(document.body).boxSizing),
          'border-box',
          'Bootstrap CSS must load in the fixture',
        );
      }
      async function layout() {
        // Wait for browser layout/scroll anchoring to settle without arbitrary delays.
        return page.evaluate(
          () =>
            new Promise((done) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => {
                  const nav = document.querySelector('.pagination');
                  const rect = nav.getBoundingClientRect();
                  done({
                    top: rect.top,
                    bottom: rect.bottom,
                    height: rect.height,
                    viewport: innerHeight,
                    scroll: scrollY,
                    documentHeight: document.documentElement.scrollHeight,
                    focus: document.activeElement.tagName + '#' + document.activeElement.id,
                    focusInNav: nav.contains(document.activeElement),
                  });
                }),
              ),
            ),
        );
      }
      const action = (name) => `[data-page-action="${name}"]`;
      const activePage = () => page.$eval('[aria-current="page"]', (node) => Number(node.textContent));
      const numbers = () => page.$$eval('[data-page-number]', (nodes) => nodes.map((node) => Number(node.textContent)));
      async function go(value, enter = false) {
        await page.$eval(
          '#catalogPageInput',
          (node, text) => {
            node.value = text;
            node.dispatchEvent(new Event('input', { bubbles: true }));
          },
          value,
        );
        if (enter) {
          await page.focus('#catalogPageInput');
          await page.keyboard.press('Enter');
        } else await page.click('#catalogPageGo');
      }
      async function assertVisible() {
        const state = await layout();
        assert.ok(state.top >= -1 && state.bottom <= state.viewport + 1, JSON.stringify(state));
        assert.ok(state.focusInNav, 'focus stays in pagination');
        return state;
      }

      await t.test('page windows, anchors, ellipses and boundary buttons reflect the result count', async () => {
        await open();
        const initialRequests = requests;
        const initialHistory = await page.evaluate(() => history.length);
        assert.deepEqual(await numbers(), [1, 2, 3, 4, 5, 13]);
        assert.equal(await page.$eval(action('first'), (node) => node.disabled), true);
        assert.equal(await page.$eval(action('previous'), (node) => node.disabled), true);
        await go('7');
        assert.equal(await activePage(), 7);
        assert.equal(await page.$$eval('[data-page-action]', (nodes) => nodes.every((node) => !node.disabled)), true);
        assert.deepEqual(await numbers(), [1, 5, 6, 7, 8, 9, 13]);
        assert.equal(await page.$$('.ellipsis').then((nodes) => nodes.length), 2);
        await page.click(action('last'));
        assert.equal(await activePage(), 13);
        assert.deepEqual(await numbers(), [1, 9, 10, 11, 12, 13]);
        assert.equal(await page.$eval(action('last'), (node) => node.disabled), true);
        assert.equal(await page.$eval(action('next'), (node) => node.disabled), true);
        assert.equal(await page.$eval('#recordCount', (node) => node.textContent), 'Showing 121–123 of 123 results');
        // A dispatched click cannot bypass a disabled boundary control.
        await page.$eval(action('next'), (node) => node.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        assert.equal(await activePage(), 13);
        await page.click(action('previous'));
        assert.equal(await activePage(), 12);
        await page.click(action('first'));
        assert.equal(await activePage(), 1);
        await page.click('[data-page-number="3"]');
        assert.equal(await activePage(), 3);
        assert.equal(requests, initialRequests, 'page navigation makes no results requests');
        assert.equal(
          await page.evaluate(() => history.length),
          initialHistory,
          'existing replaceState pagination behavior',
        );
        assert.match(page.url(), /page=3/);
        assert.match(page.url(), /itemsPerPage=10/);
      });

      await t.test('Go and Enter reject invalid input without changing page, URL, results or requests', async () => {
        await open();
        await go('7', true);
        assert.equal(await activePage(), 7);
        const url = page.url(),
          count = requests;
        for (const value of [
          '',
          ' ',
          '0',
          '-1',
          '1.5',
          '1e1',
          '0xA',
          'NaN',
          'Infinity',
          '14',
          '9007199254740992',
          '2abc',
        ]) {
          await go(value);
          assert.equal(await activePage(), 7, value);
          assert.equal(page.url(), url);
          assert.equal(await page.$eval('#catalogPageInput', (node) => node.getAttribute('aria-invalid')), 'true');
          assert.match(await page.$eval('#catalogPageError', (node) => node.textContent), /1 to 13/);
          assert.equal(await page.evaluate(() => document.activeElement.id), 'catalogPageInput');
        }
        await go(' 02 ', true);
        assert.equal(await activePage(), 2);
        assert.equal(await page.$eval('#catalogPageInput', (node) => node.value), '2');
        assert.equal(await page.$eval('#catalogPageError', (node) => node.hidden), true);
        assert.equal(requests, count);
      });

      await t.test(
        'empty, single-page, filtered and resized results update navigation and preserve URL criteria',
        async () => {
          await open({ query: '?itemsPerPage=10&page=999#results' });
          assert.equal(await activePage(), 13, 'out-of-range initial URL clamps to the last page');
          const count = requests;
          await page.select('#itemsPerPage', '50');
          assert.equal(await activePage(), 1);
          assert.equal(await page.$eval('#catalogPageTotal', (node) => node.textContent), 'of 3');
          assert.equal(requests, count);
          assert.match(page.url(), /itemsPerPage=50#results$/);
          for (const [filter, total] of [
            ['Only one', 1],
            ['Missing', 0],
            ['Practice', 3],
          ]) {
            await page.$eval(
              '#filterForm',
              (node, value) => {
                node.querySelectorAll('[data-filter-option="features"]').forEach((option) => {
                  option.checked = option.value === value;
                });
                node
                  .querySelector('[data-filter-option="features"]')
                  .dispatchEvent(new Event('change', { bubbles: true }));
              },
              filter,
            );
            await page.waitForFunction(
              (expected) => document.getElementById('catalogPageTotal').textContent === `of ${expected}`,
              {},
              total,
            );
            assert.match(page.url(), new RegExp(`features=${filter.replace(' ', '\\+')}`));
            if (total <= 1) {
              assert.equal(
                await page.$$eval('[data-page-action]', (nodes) => nodes.every((node) => node.disabled)),
                true,
              );
              assert.equal(await page.$eval('#catalogPageInput', (node) => node.disabled), total === 0);
              assert.equal(await page.$eval('#catalogPageGo', (node) => node.disabled), total === 0);
              assert.deepEqual(await numbers(), total ? [1] : []);
            }
          }
          await page.click(action('next'));
          assert.match(page.url(), /features=Practice/);
          assert.match(page.url(), /#results$/);
          await page.reload({ waitUntil: 'load' });
          await page.waitForFunction(() => document.querySelector('[aria-current="page"]')?.textContent === '2');
          assert.equal(await page.$eval('#itemsPerPage', (node) => node.value), '50');
        },
      );

      await t.test('current-page, cross-page and all-matching selections survive every navigation route', async () => {
        await open({ admin: true });
        await page.waitForFunction(() => !document.getElementById('catalogSelectPage').disabled);
        const count = requests;
        await page.click('#catalogSelectPage');
        await page.click(action('next'));
        await page.click('.catalog-select-record');
        await go('7', true);
        await page.click(action('last'));
        await page.click(action('first'));
        assert.equal(await page.$eval('#catalogSelectPage', (node) => node.checked), true);
        assert.equal(await page.$eval('#catalogBulkDeleteLabel', (node) => node.textContent), 'Delete records (11)');
        await page.click(action('next'));
        assert.equal(await page.$eval('.catalog-select-record', (node) => node.checked), true);
        await page.click('#catalogSelectMatching');
        await page.click(action('last'));
        assert.equal(await page.$$eval('.catalog-select-record', (nodes) => nodes.every((node) => node.checked)), true);
        await page.select('#itemsPerPage', '25');
        assert.equal(await page.$eval('#catalogSelectMatching', (node) => node.checked), true);
        assert.equal(await page.$eval('#catalogBulkDeleteLabel', (node) => node.textContent), 'Delete records (123)');
        assert.equal(requests, count);
      });

      await t.test(
        'variable-height pages, short last page, focus and browser anchoring work with mouse, keyboard and touch',
        async () => {
          for (const viewport of [{ width: 1440 }, { width: 390, mobile: true }, { width: 320, mobile: true }]) {
            for (const anchoring of ['auto', 'none']) {
              await open(viewport);
              await page.evaluate((value) => {
                document.documentElement.style.overflowAnchor = value;
              }, anchoring);
              await page.$eval('.pagination', (node) => node.scrollIntoView({ block: 'end', behavior: 'instant' }));
              const before = await layout();
              const navHandle = await page.$('.pagination');
              const nextHandle = await page.$(action('next'));
              const inputHandle = await page.$('#catalogPageInput');
              if (viewport.mobile) await page.tap(action('next'));
              else await page.click(action('next'));
              const taller = await assertVisible();
              assert.ok(taller.documentHeight > before.documentHeight + 100, 'fixture has substantially taller rows');
              assert.ok(
                Math.abs(taller.top - before.top) < 2,
                `control viewport position is retained: ${JSON.stringify({ viewport, anchoring, before, taller })}`,
              );
              await page.focus(action('previous'));
              await page.keyboard.press('Enter');
              const shorter = await assertVisible();
              assert.ok(shorter.scroll < taller.scroll, 'scroll adjusts/clamps for shorter pages');
              assert.equal(
                await page.evaluate(() => document.activeElement.getAttribute('aria-current')),
                'page',
                'disabled Prev transfers focus to current page',
              );
              await page.focus(action('next'));
              await page.keyboard.press('Space');
              await assertVisible();
              assert.equal(await activePage(), 2);
              await go('13', true);
              await assertVisible();
              await page.focus(action('first'));
              await page.keyboard.press('Enter');
              await assertVisible();
              await page.click('[data-page-number="5"]');
              await assertVisible();
              assert.equal(await page.evaluate(() => document.activeElement.dataset.pageNumber), '5');
              assert.equal(await navHandle.evaluate((node) => node === document.querySelector('.pagination')), true);
              assert.equal(
                await nextHandle.evaluate((node) => node === document.querySelector('[data-page-action="next"]')),
                true,
              );
              assert.equal(
                await inputHandle.evaluate((node) => node === document.getElementById('catalogPageInput')),
                true,
              );
              assert.equal(
                await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
                true,
                JSON.stringify(
                  await page.evaluate(() => ({
                    width: innerWidth,
                    scrollWidth: document.documentElement.scrollWidth,
                    overflowing: [...document.querySelectorAll('body *')]
                      .filter((node) => node.getBoundingClientRect().right > innerWidth)
                      .slice(0, 10)
                      .map((node) => [node.tagName, node.className, node.getBoundingClientRect().right]),
                  })),
                ),
              );
              assert.equal(
                await page.$$eval('.pagination button', (nodes) =>
                  nodes.every((node) => node.getBoundingClientRect().height >= 44),
                ),
                true,
              );
              await page.focus('#catalogPageInput');
              await page.keyboard.press('Tab');
              assert.equal(await page.evaluate(() => document.activeElement.id), 'catalogPageGo');
            }
          }
          mkdirSync('/tmp/splice-pagination', { recursive: true });
          await page.screenshot({ path: '/tmp/splice-pagination/mobile.png' });
          await open();
          await go('7');
          await page.screenshot({ path: '/tmp/splice-pagination/desktop.png' });
        },
      );

      await t.test(
        'shared dropdown keeps destinations and Bootstrap behavior for public and admin layouts',
        async () => {
          for (const admin of [false, true]) {
            await open({ width: 390, mobile: true, admin });
            await page.tap('#catalogDropdown');
            await page.waitForSelector('[aria-labelledby="catalogDropdown"].show');
            assert.equal(await page.$eval('#catalogDropdown', (node) => node.getAttribute('aria-expanded')), 'true');
            assert.deepEqual(
              await page.$$eval('[aria-labelledby="catalogDropdown"] a', (nodes) =>
                nodes.map((node) => [node.textContent, node.getAttribute('href')]),
              ),
              [
                ['Content Catalog', '/catalog/'],
                ['Tools Catalog', '/toolcatalog/'],
                ['Dataset Catalog', '/datasetcatalog/'],
                ['Search Explanation', '/ontology/tiles/'],
              ],
            );
            assert.equal(Boolean(await page.$('a[href="/admin/usage-statistics"]')), admin);
            await page.keyboard.press('Escape');
            assert.equal(await page.$eval('#catalogDropdown', (node) => node.getAttribute('aria-expanded')), 'false');
          }
        },
      );
      assert.deepEqual(errors, []);
    } finally {
      if (browser) await browser.close();
      await new Promise((done) => server.close(done));
    }
  },
);
