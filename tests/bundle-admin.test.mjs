import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import puppeteer from 'puppeteer';
import { bundleAdminRoutes, bundleAdminWritesEnabled } from '../src/admin-panel/bundle-admin-routes.ts';
import { BundleService } from '../src/services/BundleService.ts';
import { slc_bundle_catalog } from '../src/db/entities/SLCBundleCatalog.ts';
import { seedBundleTestContent, bundlesMysqlEnabled } from './helpers/bundles-mysql.mjs';
import { fixtureID, fixtureJob, fixtureMetadata, openBundleAdminFixture } from './helpers/bundle-admin-fixture.mjs';
import express from 'express';
import { once } from 'node:events';
import { checkActionMenu } from './helpers/admin-action-menu.mjs';

const root = '/admin/resources/slc_bundle_catalog';
const show = (id) => `${root}/records/${id}/show`;
const edit = (id) => `${root}/records/${id}/edit`;
const api = (path = '') => `/admin/bundles${path}`;
const actor = { subject: 'fixture-admin', roles: ['admin'] };
const chrome = process.env.CHROME_BIN;
const chromeWS = process.env.BUNDLE_ADMIN_BROWSER_WS;
const bootstrap = resolve('node_modules/.cache/usage-dashboard');
const screenshots = process.env.BUNDLE_ADMIN_SCREENSHOTS || '/tmp/splice-phase5-screenshots';

test('Bundle administrator writes require an explicit development opt-in', () => {
  assert.equal(bundleAdminWritesEnabled({}), false);
  assert.equal(bundleAdminWritesEnabled({ NODE_ENV: 'development' }), false);
  assert.equal(bundleAdminWritesEnabled({ NODE_ENV: 'development', BUNDLE_ADMIN_WRITES: 'false' }), false);
  assert.equal(bundleAdminWritesEnabled({ NODE_ENV: 'development', BUNDLE_ADMIN_WRITES: 'true' }), true);
  assert.equal(bundleAdminWritesEnabled({ NODE_ENV: 'production', BUNDLE_ADMIN_WRITES: 'true' }), false);
});

test('Phase 5 Bundle AdminJS with disposable MySQL', { skip: !bundlesMysqlEnabled, timeout: 240_000 }, async (t) => {
  const fixture = await openBundleAdminFixture({ test: t });
  const { db, origin, ids } = fixture;
  t.after(() => fixture.close());
  const bundles = new BundleService(db);

  const request = (path, { cookie, body, sameOrigin = true } = {}) =>
    fetch(origin + path, {
      redirect: 'manual',
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body === undefined
          ? {}
          : {
              'content-type': 'application/json',
              'x-splice-csrf': '1',
              origin: sameOrigin ? origin : 'https://example.invalid',
            }),
      },
    });
  const login = async (role) => {
    const response = await request('/fixture/login', { body: { role } });
    assert.equal(response.status, 303);
    return response.headers.get('set-cookie').split(';')[0];
  };
  const admin = await login('admin');
  const owner = await login('contributor');
  const other = await login('other');
  const get = (path) => request(path, { cookie: admin });
  const post = (path, body) => request(path, { cookie: admin, body });
  const read = async (id) => (await get(api(`/${id}`))).json();
  const payload = (name, extra = {}) => ({ metadata: fixtureMetadata(name, extra) });

  await t.test('native database-backed list pages and graph snapshots', async () => {
    const list = '/admin/api/resources/slc_bundle_catalog/actions/list';
    const first = await (await get(list + '?page=1&perPage=10')).json();
    const second = await (await get(list + '?page=2&perPage=10')).json();
    assert.equal(first.meta.total, 14);
    assert.equal(first.records.length, 10);
    assert.equal(second.records.length, 4);
    assert.equal(first.records.find((record) => Number(record.id) === ids.graphs).params.membershipCount, 4);
    assert.ok(first.records.every((record) => !second.records.some((next) => next.id === record.id)));

    const dashboard = await (await get('/admin/api/dashboard')).json();
    assert.equal(dashboard.counts.bundles, 14);
    assert.equal(dashboard.bundleWrites, true);
    const data = await read(ids.graphs);
    assert.deepEqual(
      data.contains.map((row) => row.issue),
      [null, null, 'wrong-level', 'ambiguous'],
    );
    assert.equal(data.contains[0].target.title, 'Fixture Section — Shared algorithms');
    assert.equal(data.contains[2].candidates[0].title, 'Fixture Content — activity');
    assert.deepEqual(
      data.contains[3].candidates.map((target) => target.catalog),
      ['SLCBundle', 'SLCItem'],
    );
    assert.deepEqual(
      (await read(ids.shared)).appearsIn.map((row) => row.id),
      [ids.graphs, ids.search],
    );
    assert.equal((await read(ids.prose)).contains.length, 0);
  });

  await t.test('native write bypass, authorization, same origin, and default disabled writes', async () => {
    const native = '/admin/api/resources/slc_bundle_catalog';
    assert.equal((await request(api(), { body: payload('unauthenticated') })).status, 401);
    assert.equal((await request(api(), { cookie: owner, body: payload('contributor') })).status, 403);
    assert.equal(
      (await request(api(), { cookie: admin, body: payload('cross-origin'), sameOrigin: false })).status,
      403,
    );
    for (const route of [
      '/actions/new',
      `/records/${ids.prose}/edit`,
      `/records/${ids.prose}/delete`,
      `/bulk/bulkDelete?recordIds=${ids.prose}`,
    ]) {
      const response = await post(native + route, fixtureMetadata('native-bypass'));
      assert.ok(response.status >= 400 || (await response.json()).notice?.type === 'error', route);
    }
    assert.equal(await bundles.getBundle(fixtureID('native-bypass')), null);
    assert.ok(await bundles.getBundleById(ids.prose));

    const locked = express();
    locked.use(express.json());
    locked.use((req, _res, next) => {
      req.oidc = { isAuthenticated: () => true, user: { sub: actor.subject, 'https://roles': actor.roles } };
      next();
    });
    locked.use(bundleAdminRoutes(db));
    const server = locked.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}`, {
        method: 'POST',
        body: JSON.stringify(payload('disabled')),
        headers: { 'content-type': 'application/json', 'x-splice-csrf': '1', origin },
      });
      assert.equal(response.status, 403);
      assert.match((await response.json()).message, /Live Bundle writes are disabled/);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  await t.test(
    'canonical forms reject malformed input and preserve identity, optional warnings, and omitted contains',
    async () => {
      const invalid = await post(api(), payload('invalid', { catalog_type: null, url: 'javascript:alert(1)', author: 42 }));
      assert.equal(invalid.status, 422);
      const invalidFindings = (await invalid.json()).findings;
      assert.ok(invalidFindings.some((entry) => entry.property === 'url' && entry.severity === 'error'));
      assert.ok(invalidFindings.some((entry) => entry.property === 'author' && entry.severity === 'error'));
      assert.ok(invalidFindings.some((entry) => entry.property === 'catalog_type' && entry.severity === 'error'));
      assert.equal(await bundles.getBundle(fixtureID('invalid')), null);

      const created = await post(
        api(),
        payload('warning-only', {
          contains: [fixtureID('activity')],
          type: 'custom',
          license: '',
          description: '',
        }),
      );
      assert.equal(created.status, 201);
      const { id, findings } = await created.json();
      assert.ok(findings.some((entry) => entry.property === 'license' && entry.severity === 'heavy-warning'));
      assert.ok(findings.some((entry) => entry.property === 'type' && entry.severity === 'light-warning'));
      assert.equal((await post(api(), payload('warning-only'))).status, 409);

      const snapshot = await read(id);
      assert.equal(
        (await post(api(`/${id}/edit`), { metadata: { persistentID: 'renamed' }, revision: snapshot.revision })).status,
        400,
      );
      const updated = await post(api(`/${id}/edit`), {
        metadata: { title: 'Synthetic update' },
        revision: snapshot.revision,
      });
      assert.equal(updated.status, 200);
      const after = await read(id);
      assert.equal(after.bundle.id, id);
      assert.equal(after.bundle.persistentID, fixtureID('warning-only'));
      assert.deepEqual(after.contains, snapshot.contains);
      const cleared = await post(api(`/${id}/edit`), { metadata: { contains: [] }, revision: after.revision });
      assert.equal(cleared.status, 200);
      assert.deepEqual((await read(id)).contains, []);
    },
  );

  await t.test('exact lookup, ordered additions and removal, and stale revisions', async () => {
    const lookup = (id) => get(api(`/${ids.shared}/lookup?${new URLSearchParams({ persistentID: id })}`));
    assert.equal((await (await lookup(fixtureID('activity'))).json()).target.catalog, 'SLCItem');
    assert.equal((await (await lookup(fixtureID('ACTIVITY'))).json()).issue, 'missing');
    assert.equal((await (await lookup(fixtureID('collision'))).json()).issue, 'ambiguous');

    const current = await read(ids.shared);
    const operation = (values) => post(api(`/${ids.shared}/memberships`), values);
    const added = await operation({
      operation: 'add',
      persistentID: fixtureID('activity'),
      revision: current.revision,
    });
    assert.equal(added.status, 200);
    const second = await added.json();
    assert.equal((await operation({ operation: 'remove', position: 0, revision: current.revision })).status, 409);
    const moved = await operation({ operation: 'reorder', positions: [2, 0, 1], revision: second.revision });
    assert.equal(moved.status, 200);
    const movedData = await moved.json();
    assert.deepEqual(
      movedData.contains.map((row) => row.persistentID),
      [fixtureID('activity'), fixtureID('activity'), fixtureID('missing-activity')],
    );
    const removed = await operation({ operation: 'remove', position: 0, revision: movedData.revision });
    assert.equal(removed.status, 200);
    assert.equal((await removed.json()).contains.length, 2);
    assert.ok((await (await lookup(fixtureID('activity'))).json()).target);
  });

  await t.test(
    'one-use deletion previews protect graph edits, shared children and cross-catalog ambiguities',
    async () => {
      const preview = async (ids) => {
        const response = await post(api('/deletion/preview'), { ids });
        assert.equal(response.status, 200);
        return response.json();
      };
      const execute = (confirmationToken) => post(api('/deletion/execute'), { confirmationToken });
      const affected = await preview([ids.shared]);
      assert.equal(affected.incomingCount, 2);
      assert.deepEqual(
        affected.incoming.map((incoming) => incoming.parentId),
        [ids.graphs, ids.search],
      );

      const search = await read(ids.search);
      await post(api(`/${ids.search}/memberships`), {
        operation: 'add',
        persistentID: fixtureID('missing-section'),
        revision: search.revision,
      });
      // Updating an unrelated declaration in a parent does not affect the attributable incoming row.
      const graphs = await read(ids.graphs);
      await post(api(`/${ids.graphs}/memberships`), {
        operation: 'reorder',
        positions: [1, 0, 2, 3],
        revision: graphs.revision,
      });
      assert.equal((await execute(affected.confirmationToken)).status, 409);
      assert.equal((await execute(affected.confirmationToken)).status, 409);
      assert.ok(await bundles.getBundleById(ids.shared));

      const deleteChapter = await preview([ids.graphs]);
      assert.equal(deleteChapter.incoming[0].parentId, ids.book);
      assert.equal((await execute(deleteChapter.confirmationToken)).status, 200);
      assert.ok(await bundles.getBundleById(ids.shared));
      assert.deepEqual(
        (await read(ids.shared)).appearsIn.map((entry) => entry.id),
        [ids.search],
      );

      // Simulate Content committing just before its reconciliation worker runs.
      const make = async (name, type, contains) => {
        const { persistentID, ...patch } = fixtureMetadata(name, { type, contains });
        return (await bundles.upsert(actor, persistentID, patch, null)).bundle.id;
      };
      const staleChild = await make('stale-collision', 'section', []);
      const staleParent = await make('stale-collision-parent', 'chapter', [fixtureID('stale-collision')]);
      await seedBundleTestContent(db, {
        catalog_type: 'SLCItem',
        persistentID: fixtureID('stale-collision'),
        title: 'Synthetic late collision',
        platform_name: 'Fixture platform',
      });
      assert.equal((await read(staleParent)).contains[0].issue, 'ambiguous');
      const both = await preview([staleChild, ids.collision]);
      assert.equal(both.incomingCount, 0);
      assert.deepEqual((await (await execute(both.confirmationToken)).json()).deleted, [staleChild, ids.collision]);
      assert.equal((await read(staleParent)).contains[0].persistentID, fixtureID('stale-collision'));
      assert.equal((await read(staleParent)).contains[0].issue, 'wrong-level');
      assert.equal((await execute(both.confirmationToken)).status, 409);
    },
  );

  await t.test('qualified history links and the existing review and download authorization', async () => {
    const url =
      '/admin/api/resources/ValidationJobConstraint/actions/list?' +
      new URLSearchParams({
        'filters.catalog_type': 'SLCBundle',
        'filters.persistentID': fixtureID('shared'),
      });
    const list = await (await get(url)).json();
    assert.equal(list.records[0].catalogReference.catalog, 'SLCBundle');
    assert.equal(list.records[0].catalogReference.id, ids.shared);
    assert.equal((await request(url, { cookie: owner })).status, 403);
    for (const suffix of ['', '/sse']) {
      const path = `/review/${fixtureJob}${suffix}`;
      assert.equal((await request(path)).status, 401);
      assert.equal((await request(path, { cookie: other })).status, 404);
      assert.equal((await request(path, { cookie: owner })).status, 200);
      assert.equal((await get(path)).status, 200);
    }
    assert.equal((await request('/download-validation-results', { cookie: owner })).status, 403);
    const download = await get('/download-validation-results');
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), /validation_results\.json/);
    assert.ok(Array.isArray(await download.json()));
  });

  await t.test(
    'browser actions and responsive visual evidence',
    {
      skip: !(chromeWS || (chrome && existsSync(chrome))) ? 'Set BUNDLE_ADMIN_BROWSER_WS or CHROME_BIN' : false,
    },
    async (browserTest) => {
      await post('/fixture/reset', {});
      await mkdir(screenshots, { recursive: true });
      const browser = chromeWS
        ? await puppeteer.connect({ browserWSEndpoint: chromeWS })
        : await puppeteer.launch({ executablePath: chrome, headless: true });
      try {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.setRequestInterception(true);
        let failList = false;
        page.on('request', async (request) => {
          const url = new URL(request.url());
          if (url.origin !== origin) {
            const assets = {
              'bootstrap.min.css': 'text/css',
              'bootstrap.bundle.min.js': 'application/javascript',
            };
            const name = url.pathname.split('/').pop();
            if (url.hostname !== 'cdn.jsdelivr.net' || !assets[name]) return request.abort();
            const file = join(bootstrap, name);
            if (!existsSync(file)) return request.continue();
            return request.respond({
              status: 200,
              contentType: assets[name],
              headers: { 'access-control-allow-origin': '*' },
              body: await readFile(file),
            });
          }
          if (failList && url.pathname === '/admin/api/resources/slc_bundle_catalog/actions/list') {
            return request.respond({ status: 503 });
          }
          if (!chromeWS) return request.continue();
          try {
            const response = await fetch(url, {
              headers: request.headers(), method: request.method(), body: request.postData(), redirect: 'manual',
            });
            const headers = Object.fromEntries(response.headers);
            delete headers['content-encoding'];
            delete headers['content-length'];
            return request.respond({ status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) });
          } catch {
            return request.abort();
          }
        });
        const open = (path) => page.goto(origin + path, { waitUntil: 'networkidle0' });
        const shot = (name) => page.screenshot({ path: join(screenshots, `${name}.png`) });
        const text = (value) =>
          page.waitForFunction(
            (expected) => document.body.innerText.toLowerCase().includes(expected.toLowerCase()),
            {},
            value,
          );
        await page.setViewport({ width: 1440, height: 1080 });
        await open('/fixture');
        await Promise.all([page.waitForNavigation(), page.click('button[value=admin]')]);
        await text('14 records');
        const manage = '[aria-label="Manage Bundles Catalog"]';
        assert.equal(await page.$eval(manage, (link) => link.getAttribute('href')), '/bundlecatalog/');
        await text('Browse / Edit / Delete');
        await shot('01-dashboard-1440');
        if (fixture.search) {
          await Promise.all([page.waitForNavigation(), page.click(manage)]);
          assert.equal(new URL(page.url()).pathname, '/bundlecatalog/');
          await open('/admin');
        }
        await page.click('[aria-label="Create new Bundles Catalog record"]');
        await page.waitForSelector('#bundle-field-persistentID');
        await browserTest.test('filtered empty table and failed initial list request remain distinct', async () => {
          await open(root + '?filters.title=missing-title');
          await text('No records match the current filters.');
          await text('0 records');
          assert.equal(await page.$$eval('th[data-property-name]', (headers) => headers.length), 5);
          assert.ok(await page.$('[data-css="slc_bundle_catalog-filter-button"]'));
          failList = true;
          try {
            await open(root);
            await text('Could not load records.');
            assert.doesNotMatch(await page.$eval('.splice-admin-list-summary', (el) => el.innerText), /0 records/);
            assert.doesNotMatch(await page.$eval('.splice-admin-list-table', (el) => el.innerText), /No records/);
          } finally {
            failList = false;
          }
          await page.click('.splice-admin-refresh-list');
          await text('14 records');
        });

        await browserTest.test('zero, one and multiple records from MySQL show the shared list shell', async () => {
          const existing = await db.getRepository(slc_bundle_catalog).find();
          try {
            for (const { persistentID } of existing) await bundles.deleteBundle(actor, persistentID);
            await open(root);
            await text('Bundles Catalog');
            await text('No records in this catalog yet.');
            await text('0 records');
            assert.equal(await page.$$eval('th[data-property-name]', (headers) => headers.length), 5);
            assert.ok(await page.$('[data-css="slc_bundle_catalog-filter-button"]'));
            await text('Create New');
            await shot('10-bundles-empty-1440');
            const { persistentID, catalog_type, ...patch } = fixtureMetadata('only-bundle');
            await bundles.upsert(actor, persistentID, patch, null);
            await open(root);
            await text('1 record');
            assert.equal(await page.$$eval('tbody tr[data-id]', (rows) => rows.length), 1);
          } finally {
            assert.equal((await post('/fixture/reset', {})).status, 200);
          }
        });
        await open(root + '?perPage=10');
        await text('Showing 1–10 of 14 records');
        await shot('02-bundles-list-1440');

        await page.locator('.splice-admin-list-actions a').filter((link) => link.textContent.includes('Create New')).click();
        await page.waitForSelector('#bundle-field-persistentID');
        await shot('03-create-bundle-1440');
        await page.type('#bundle-field-persistentID', fixtureID('browser-created'));
        await page.type('#bundle-field-title', 'Fixture Browser — Warnings');
        await page.type('#bundle-field-type', 'section');
        await page.type('#bundle-field-platform_name', 'Fixture platform');
        await page.type('#bundle-field-url', 'https://example.invalid/browser-fixture');
        await page.type('#bundle-field-natural_language', 'en');
        await page.click('button[data-css="bundle-form-save"], form[data-css="bundle-form"] button[type="submit"]');
        await text('Bundle saved.');
        await text('heavy warning');
        await page.$eval('.splice-bundle-findings', (element) => element.scrollIntoView({ block: 'center' }));
        await shot('06-validation-warnings-1440');

        await open(show(ids.shared));
        await text('Fixture Content — activity');
        await text('Fixture Chapter — Search');
        await shot('04-bundle-detail-1440');
        await open(edit(ids.shared));
        await page.waitForSelector('#bundle-child-id');
        await shot('04-edit-bundle-1440');
        await page.type('#bundle-child-id', fixtureID('activity'));
        await page.click('.splice-bundle-lookup button');
        await text('Add membership');
        await shot('05-membership-editor-1440');
        await page.locator('::-p-text(Add membership)').click();
        await text('Memberships saved.');
        await page.click('[aria-label="Move member 3 up"]');
        await page.waitForFunction(() =>
          document.querySelectorAll('.splice-bundle-members li')[1]?.innerText.includes('Fixture Content'),
        );
        await page.click('[aria-label="Remove member 2"]');
        await page.waitForFunction(
          () => document.querySelectorAll('[data-section=membership-editor] ol li').length === 2,
        );

        await open(root);
        const sharedRow = `tr[data-id="${ids.shared}"]`;
        const trigger = `${sharedRow} [data-testid=actions-dropdown]`;
        await page.focus(trigger);
        await page.keyboard.press('Enter');
        const menu = `${sharedRow} .splice-admin-row-action-links:popover-open`;
        await page.waitForSelector(menu);
        assert.deepEqual(
          await page.$$eval(`${menu} :is(a, button)`, (actions) => actions.map((action) => action.textContent.trim())),
          ['View', 'Edit', 'Delete'],
        );
        const deleteButton = `${menu} button.splice-admin-catalog-delete[data-testid=action-delete]`;
        await page.waitForSelector(deleteButton);
        for (const label of ['View', 'Edit', 'Delete']) {
          await page.keyboard.press('Tab');
          assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), label);
        }
        await page.keyboard.press('Space');
        await text('Affected incoming memberships (2)');
        await shot('07-deletion-confirmation-1440');
        await page.keyboard.press('Escape');
        await page.waitForSelector('dialog[open]', { hidden: true });
        await page.waitForFunction(
          (selector) => document.querySelector(selector) === document.activeElement,
          {},
          trigger,
        );
        await browserTest.test('public row actions and search use the protected Bundle workflows', {
          skip: !fixture.search,
        }, async () => {
          const created = await bundles.getBundle(fixtureID('browser-created'));
          assert.ok(created);
          const id = created.bundle.id;
          const parent = await post(api(), payload('browser-parent', { contains: [created.bundle.persistentID] }));
          assert.equal(parent.status, 201);
          const parentId = (await parent.json()).id;
          const catalog = '/bundlecatalog/?query=Browser';
          for (const cookie of [undefined, owner]) {
            const html = await (await request(catalog, { cookie })).text();
            assert.match(html, /Fixture Browser/);
            assert.doesNotMatch(html, /catalog-row-edit|catalog-row-delete/);
            assert.equal((await request(api('/deletion/preview'), { cookie, body: { ids: [id] } })).status,
              cookie ? 403 : 401);
          }
          const row = `tr[data-catalog-record-id="${id}"]`;
          const menu = `${row} .catalog-row-actions-toggle`;
          await open(catalog);
          await page.click(menu);
          await Promise.all([page.waitForNavigation(), page.click(`${row} .catalog-row-view`)]);
          assert.equal(new URL(page.url()).pathname, `/bundlecatalog/item/${id}`);
          await open(catalog);
          await page.click(menu);
          await Promise.all([page.waitForNavigation(), page.click(`${row} .catalog-row-edit`)]);
          await page.waitForSelector('#bundle-child-id');
          assert.equal(new URL(page.url()).pathname, edit(id));
          await page.$eval('#bundle-field-title', (element) => element.select());
          await page.keyboard.type('Fixture Browser Revised');
          const [edited] = await Promise.all([
            page.waitForResponse((response) => response.url().endsWith(api(`/${id}/edit`))),
            page.click('form[data-css="bundle-form"] button[type="submit"]'),
          ]);
          assert.equal(edited.status(), 200);
          assert.equal((await read(id)).bundle.title, 'Fixture Browser Revised');
          assert.match(await (await get('/bundlecatalog/?query=Revised')).text(), /Fixture Browser Revised/);

          const returnLink = `form[data-css="bundle-form"] a[href="${catalog}"]`;
          await page.waitForSelector(returnLink);
          await Promise.all([page.waitForNavigation(), page.click(returnLink)]);
          assert.equal(new URL(page.url()).search, '?query=Browser');
          await page.click(menu);
          await page.click(`${row} .catalog-row-delete`);
          await page.waitForSelector('#catalogDeleteConfirm:not([disabled])', { visible: true });
          await page.waitForFunction(() => {
            const style = getComputedStyle(document.getElementById('catalogDeleteModal'));
            return style.position === 'fixed' && style.opacity === '1';
          });
          await text('Affected incoming memberships (1)');
          await shot('11-public-deletion-confirmation-1440');
          const [deleted] = await Promise.all([
            page.waitForResponse((response) => response.url().endsWith(api('/deletion/execute'))),
            page.waitForNavigation(),
            page.click('#catalogDeleteConfirm'),
          ]);
          assert.equal(deleted.status(), 200);
          assert.equal(await bundles.getBundleById(id), null);
          assert.deepEqual((await read(parentId)).contains, []);
          assert.doesNotMatch(await (await get('/bundlecatalog/?query=Revised')).text(), /Fixture Browser Revised/);

          const another = await post(api(), payload('browser-bulk'));
          assert.equal(another.status, 201);
          const anotherId = (await another.json()).id;
          await open(catalog);
          await page.click('#catalogSelectMatching');
          await text('2 selected across all pages');
          await page.click('#catalogBulkDelete');
          await page.waitForSelector('#catalogDeleteConfirm:not([disabled])', { visible: true });
          assert.equal(await page.$eval('#catalogDeleteButtonLabel', (node) => node.textContent), 'Delete 2 records');
          const [bulk] = await Promise.all([
            page.waitForResponse((response) => response.url().endsWith(api('/deletion/execute'))),
            page.waitForNavigation(),
            page.click('#catalogDeleteConfirm'),
          ]);
          assert.equal(bulk.status(), 200);
          assert.equal(await bundles.getBundleById(parentId), null);
          assert.equal(await bundles.getBundleById(anotherId), null);
        });
        await page.setViewport({ width: 375, height: 850, isMobile: true, hasTouch: true });
        await open(root);
        await text('Fixture Section');
        await checkActionMenu({ page });
        await shot('08-mobile-list-375');
        await open(edit(ids.shared));
        await page.waitForSelector('#bundle-child-id');
        await shot('09-mobile-edit-375');
        await page.setViewport({ width: 1440, height: 1080 });
        await open(root);
        const selected = ['search', 'prose'].map((key) => ids[key]);
        for (const id of selected) await page.click(`[aria-label="Select record ${id}"]`);
        await page.click('[data-testid=action-bulkDelete]');
        await text('Affected incoming memberships');
        const confirm = 'dialog[open] .splice-admin-delete-confirm:not([disabled])';
        assert.equal(await page.$eval(confirm, (element) => element.textContent.trim()), 'Delete 2 Bundles');
        const [deleted] = await Promise.all([
          page.waitForResponse((response) => response.url().endsWith('/admin/bundles/deletion/execute')),
          page.click(confirm),
        ]);
        assert.equal(deleted.status(), 200);
        await page.waitForFunction(
          (ids) => !ids.some((id) => document.querySelector(`tr[data-id="${id}"]`)),
          {},
          selected,
        );
        assert.ok(await bundles.getBundleById(ids.shared));
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
  );
});
