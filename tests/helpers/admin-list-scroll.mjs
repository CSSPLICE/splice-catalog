import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const measurements = [];
const directory = process.env.ADMIN_LIST_SCROLL_ARTIFACTS || '/private/tmp/splice-admin-pagination';

export function syntheticDatasetRows() {
  return Array.from({ length: 49 }, (_, index) => ({
    id: index + 1,
    title: index % 5 ? null : `Synthetic Dataset ${index + 1}`,
    dataset_name: index % 4 ? `Synthetic legacy name ${index + 1}` : null,
    resource_url: `https://example.test/dataset/${index + 1}`,
    rights: index % 3 === 0 ? '0' : index % 3 === 1 ? 'CC BY 4.0' : null,
  }));
}

export async function checkCatalogScroll({ t, page, config, rows, open, ready, setDelay }) {
  const original = structuredClone(rows);
  const source = process.env.ADMIN_DATASET_LOCAL_SNAPSHOT;
  const datasets = source ? JSON.parse(await readFile(source, 'utf8')) : syntheticDatasetRows();
  const fixture =
    config.key === 'dataset'
      ? datasets.map((row, index) => ({
          ...row,
          id: row.id ?? index + 1,
          rights: row.rights == null ? null : String(row.rights),
        }))
      : original.slice(0, config.key === 'tools' ? 15 : original.length);
  const baseline = Boolean(process.env.ADMIN_LIST_SCROLL_BASELINE);
  const settle = () =>
    page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const sample = () =>
    page.evaluate(() => {
      const nav = document.querySelector('.splice-admin-list-footer');
      const app = document.querySelector('[data-css="app-content"]');
      return {
        windowY: scrollY,
        appY: app.scrollTop,
        appMax: app.scrollHeight - app.clientHeight,
        footerTop: nav.getBoundingClientRect().top,
        tableHeight: document.querySelector('.splice-admin-list-table').getBoundingClientRect().height,
        summaryHeight: document.querySelector('.splice-admin-list-summary').getBoundingClientRect().height,
        rows: document.querySelectorAll('tbody [data-id]').length,
        focused: document.activeElement?.tagName,
        focusInPager: nav.contains(document.activeElement),
      };
    });
  const align = async () => {
    await page.$eval('.splice-admin-list-footer', (node) => node.scrollIntoView({ block: 'end', behavior: 'instant' }));
    await settle();
  };
  const button = (label) => page.locator(`.splice-admin-list-pages button::-p-text(${label})`).click();
  for (const width of [1440, 390]) {
    await t.test(`${config.name}: measured pagination scroll at ${width}px`, async () => {
      rows.splice(0, rows.length, ...structuredClone(fixture));
      setDelay(200);
      const size = config.key === 'tools' ? 10 : 25;
      const timeout = page.getDefaultTimeout();
      page.setDefaultTimeout(10000);
      try {
        await page.setViewport({ width, height: 900 });
        const transition = async (label, action, { resizing = false, pagerFocus = true, aligned = true } = {}) => {
          if (aligned) await align();
          await page.evaluate(() => {
            window.scrollSamples = [];
            window.scrollNodes = [
              '.splice-admin-resource-list',
              '.splice-admin-list-table',
              '.splice-admin-list-footer',
            ].map((selector) => document.querySelector(selector));
            window.sampleScroll = true;
            const tick = () => {
              const footer = document.querySelector('.splice-admin-list-footer');
              const table = document.querySelector('.splice-admin-list-table');
              window.scrollSamples.push({
                windowY: scrollY,
                appY: document.querySelector('[data-css="app-content"]').scrollTop,
                footerTop: footer?.getBoundingClientRect().top,
                tableHeight: table?.getBoundingClientRect().height,
              });
              if (window.sampleScroll) requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          });
          const before = await sample();
          await action();
          await page.waitForFunction(
            () => document.querySelector('.splice-admin-list-card')?.getAttribute('aria-busy') === 'true',
          );
          const loading = await sample();
          assert.deepEqual(
            await page.$eval('.splice-admin-list-pages button[aria-current="page"]', (node) => ({
              color: getComputedStyle(node).color,
              background: getComputedStyle(node).backgroundColor,
            })),
            { color: 'rgb(255, 255, 255)', background: 'rgb(13, 110, 253)' },
          );
          await ready();
          await settle();
          const after = await sample();
          const frames = await page.evaluate(() => {
            window.sampleScroll = false;
            return { samples: window.scrollSamples, sameNodes: window.scrollNodes.map((node) => node.isConnected) };
          });
          const record = { catalog: config.key, width, label, resizing, before, loading, after, ...frames };
          measurements.push(record);
          await mkdir(directory, { recursive: true });
          await writeFile(
            `${directory}/${baseline ? 'baseline' : 'fixed'}-measurements.json`,
            JSON.stringify(measurements, null, 2),
          );
          if (!baseline) {
            assert.ok(frames.sameNodes.every(Boolean), `${label}: list/table/footer remain mounted`);
            assert.ok(Math.abs(after.windowY - before.windowY) <= 1, `${label}: document scroll is unchanged`);
            if (!resizing) {
              assert.ok(Math.abs(after.appY - before.appY) <= 1, JSON.stringify(record));
              assert.ok(Math.abs(after.footerTop - before.footerTop) <= 1, JSON.stringify(record));
              assert.ok(
                frames.samples.every((frame) => Math.abs(frame.appY - before.appY) <= 1),
                `${label}: no transient scrolling`,
              );
              assert.ok(
                frames.samples.every((frame) => Math.abs(frame.footerTop - before.footerTop) <= 1),
                `${label}: no transient pager movement`,
              );
              assert.ok(
                frames.samples.every((frame) => Math.abs(frame.tableHeight - before.tableHeight) <= 1),
                `${label}: stable table footprint`,
              );
            } else if (Math.abs(after.footerTop - before.footerTop) > 1) {
              // Page-size/filter/deletion changes may exceed the available scroll range.
              const atLimit = after.appY <= 1 || Math.abs(after.appY - after.appMax) <= 1;
              assert.ok(atLimit, `${label}: only unavoidable scroll-range clamping may move the pager`);
            }
            if (pagerFocus) assert.ok(after.focusInPager, `${label}: focus remains in the pager`);
          }
        };
        for (const anchoring of ['auto', 'none']) {
          await open(`?perPage=${size}`);
          await page.evaluate((value) => {
            document.querySelector('[data-css="app-content"]').style.overflowAnchor = value;
            document.documentElement.style.overflowAnchor = value;
          }, anchoring);
          assert.equal(await page.$$eval('tbody [data-id]', (nodes) => nodes.length), size);
          await transition(`Next (${anchoring})`, () => button('Next ›'));
          if (config.key === 'dataset') assert.equal(await page.$$eval('tbody [data-id]', (nodes) => nodes.length), 24);
          if (config.key === 'tools') assert.equal(await page.$$eval('tbody [data-id]', (nodes) => nodes.length), 5);
          await transition(`Previous (${anchoring})`, () => button('‹ Prev'));
          await transition(`Last (${anchoring})`, () => button('Last »'));
          await transition(`First (${anchoring})`, () => button('« First'));
          await transition(`Number 2 (${anchoring})`, () => page.click('[aria-label="Page 2"]'));
          await transition(`Number 1 (${anchoring})`, () => page.click('[aria-label="Page 1"]'));
          const setInput = async (number) => {
            await page.click('input[aria-label="Go to page"]', { clickCount: 3 });
            await page.type('input[aria-label="Go to page"]', String(number));
          };
          await align();
          await setInput(Math.ceil(fixture.length / size));
          await transition(`Go via Enter (${anchoring})`, () => page.keyboard.press('Enter'));
          await align();
          await setInput(1);
          await transition(`Go via button (${anchoring})`, () =>
            page.click('.splice-admin-list-page-options form button'),
          );
          await transition(
            `Larger page size (${anchoring})`,
            () => page.select('select[aria-label="Rows per page"]', '50'),
            { resizing: true },
          );
          await transition(
            `Smaller page size (${anchoring})`,
            () => page.select('select[aria-label="Rows per page"]', String(size)),
            { resizing: true },
          );
          const active = '.splice-admin-list-pages button[aria-current="page"]';
          await page.hover(active);
          await page.$eval(active, (node) => node.focus({ preventScroll: true }));
          assert.deepEqual(
            await page.$eval(active, (node) => ({
              color: getComputedStyle(node).color,
              background: getComputedStyle(node).backgroundColor,
            })),
            { color: 'rgb(255, 255, 255)', background: 'rgb(13, 110, 253)' },
          );
          await transition(`Rapid Next and browser history (${anchoring})`, async () => {
            await page.evaluate(() => {
              const next = [...document.querySelectorAll('.splice-admin-list-pages button')].find((node) =>
                node.textContent.includes('Next'),
              );
              next.click();
              next.click();
            });
            await page.waitForFunction(() => new URLSearchParams(location.search).get('page') === '2');
            await page.evaluate(() => history.back());
            await page.waitForFunction(() => new URLSearchParams(location.search).get('page') !== '2');
            await page.evaluate(() => history.forward());
            await page.waitForFunction(() => new URLSearchParams(location.search).get('page') === '2');
          });
          assert.equal(await page.$eval('tbody [data-row-number]', (node) => Number(node.textContent)), size + 1);
          await align();
          if (anchoring === 'auto')
            await page.screenshot({ path: `${directory}/${config.key}-page-2-${width}.png`, fullPage: true });
        }
        // Full final pages use synthetic copies in memory only; the primary Dataset case remains its actual 49 saved rows.
        rows.splice(
          0,
          rows.length,
          ...Array.from({ length: 130 }, (_, index) => ({ ...fixture[index % fixture.length], id: 80001 + index })),
        );
        await open('?perPage=10');
        await transition('Full final page', () => button('Last »'));
        assert.equal(await page.$$eval('tbody [data-id]', (nodes) => nodes.length), 10);
        await transition('Return from full final page', () => button('« First'));
        await align();
        await page.click('input[aria-label="Go to page"]', { clickCount: 3 });
        await page.type('input[aria-label="Go to page"]', '6');
        await transition('Go to middle page window', () => page.keyboard.press('Enter'));
        await transition('Middle numbered page', () => page.click('[aria-label="Page 7"]'));
        await transition('First from middle page window', () => button('« First'));
        await page.$eval('thead [data-property-name="id"] a', (node) => node.scrollIntoView({ block: 'center' }));
        await settle();
        await transition('Sort', () => page.click('thead [data-property-name="id"] a'), {
          pagerFocus: false,
          aligned: false,
        });
        assert.equal(new URL(page.url()).searchParams.get('direction'), 'desc');
        // Native filter drawer omits perPage. Normalization must retain the actual list and footer nodes.
        await page.click(`[data-css="${config.model.name}-filter-button"]`);
        await page.waitForSelector(`[data-css="${config.model.name}-filter-drawer-button-apply"]`, { visible: true });
        await page.type(`input[name="filter-${config.nameField}"]`, fixture[0][config.nameField]);
        await transition(
          'Native filter normalization',
          () => page.locator(`[data-css="${config.model.name}-filter-drawer-button-apply"]`).click(),
          { resizing: true, pagerFocus: false, aligned: false },
        );
        assert.equal(new URL(page.url()).searchParams.get('perPage'), '10');
        assert.ok(
          await page.$$eval(
            `tbody [data-property-name="${config.nameField}"]`,
            (nodes, term) => nodes.every((node) => node.textContent.includes(term)),
            fixture[0][config.nameField],
          ),
        );
        // Refresh on a still-valid page must wait for row removal before restoring focus.
        rows.splice(
          0,
          rows.length,
          ...Array.from({ length: 21 }, (_, index) => ({ ...fixture[index % fixture.length], id: 91001 + index })),
        );
        await open('?page=2&perPage=10');
        await page.click('[data-id="91011"] summary');
        await page.click('[data-id="91011"] [data-testid="catalog-record-delete"]');
        await page.waitForSelector('dialog[open]');
        await transition('Delete on valid page and refresh', () => page.click('dialog .splice-admin-delete-confirm'), {
          resizing: true,
          pagerFocus: false,
          aligned: false,
        });
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForFunction(() => document.activeElement?.classList.contains('splice-admin-list-table'));
        assert.equal(new URL(page.url()).searchParams.get('page'), '2');
        assert.equal(await page.$('[data-id="91011"]'), null);
        // A real individual deletion through fixture-backed existing routes refreshes and clamps the final page.
        rows.splice(
          0,
          rows.length,
          ...Array.from({ length: 11 }, (_, index) => ({ ...fixture[index % fixture.length], id: 90001 + index })),
        );
        await open('?page=2&perPage=10');
        await page.click('[data-id="90011"] summary');
        await page.click('[data-id="90011"] [data-testid="catalog-record-delete"]');
        await page.waitForSelector('dialog[open]');
        await transition('Delete and authoritative refresh', () => page.click('dialog .splice-admin-delete-confirm'), {
          resizing: true,
          pagerFocus: false,
          aligned: false,
        });
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await ready();
        assert.equal(new URL(page.url()).searchParams.get('page'), '1');
        assert.equal(await page.$$eval('tbody [data-id]', (nodes) => nodes.length), 10);
        assert.match(
          await page.$eval('[data-testid="catalog-delete-feedback"]', (node) => node.textContent),
          /Record deleted successfully/,
        );
      } finally {
        setDelay(0);
        page.setDefaultTimeout(timeout);
        await page.evaluate(() => {
          window.sampleScroll = false;
        });
        rows.splice(0, rows.length, ...original);
      }
    });
  }
}
