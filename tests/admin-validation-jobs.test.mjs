import { checkActionMenu } from './helpers/admin-action-menu.mjs';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import formidable from 'express-formidable';
import puppeteer from 'puppeteer';
import {
  jobCatalogName,
  jobNumber,
  jobRecordLinks,
  jobStatusTone,
} from '../src/admin-panel/components/validationJobs.js';

const artifacts = '/private/tmp/splice-validation-jobs';
const uuid = (index) => `12ab34cd-5678-4123-8abc-${String(index).padStart(12, '0')}`;
const listPath = '/admin/resources/ValidationJob';

test('Validation Jobs presentation retains stored values and relative UUID destinations', () => {
  for (const [raw, label] of [
    ['SLCItem', 'Content'],
    ['SLCToolsCatalog', 'Tools'],
    ['DatasetCatalog', 'Dataset'],
    [null, 'Mixed or unspecified'],
    ['', 'Mixed or unspecified'],
    ['LegacyCatalog', 'LegacyCatalog'],
  ])
    assert.equal(jobCatalogName(raw), label);
  for (const raw of ['complete', 'failed', 'processing']) assert.equal(jobStatusTone(raw), raw);
  assert.equal(jobStatusTone('queued'), 'other');
  assert.equal(jobNumber(0), '0');
  assert.equal(jobNumber(undefined), '—');
  assert.deepEqual(jobRecordLinks({ id: uuid(1), params: { id: uuid(1) } }), {
    findings: `/admin/resources/ValidationJobConstraint?filters.job_id=${uuid(1)}`,
    review: `/review/${uuid(1)}`,
  });
});

test(
  'Validation Jobs shares list UI, authoritative counts, native actions and responsive navigation',
  { timeout: 240000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'splice-validation-jobs-')));
    process.env.ADMIN_JS_TMP_DIR = directory;
    process.env.NODE_ENV = 'production';
    let server, browser;
    try {
      const { default: AdminJS, ApiController, Router } = await import('adminjs');
      const { default: AdminJSExpress, buildAssets, buildRoutes } = await import('@adminjs/express');
      const { componentsBundler, generateUserComponentEntry } = await import('adminjs/bundler');
      const { AppDataSource } = await import('../src/db/data-source.ts');
      const { ValidationJob } = await import('../src/db/entities/ValidationJob.ts');
      const { ValidationJobConstraint } = await import('../src/db/entities/ValidationJobConstraint.ts');
      const { slc_item_catalog } = await import('../src/db/entities/SLCItemCatalog.ts');
      const { checkRole } = await import('../src/middleware/middleware.ts');
      await AppDataSource.buildMetadatas();
      AppDataSource.initialize = async () => assert.fail('Application database forbidden');
      AppDataSource.createQueryRunner = () => assert.fail('Real database queries forbidden');
      AppDataSource.getRepository = (model) => ({ metadata: AppDataSource.getMetadata(model) });
      const jobs = [],
        findings = [],
        queries = [],
        requests = [],
        removed = [],
        reviews = [],
        catalogRows = [],
        catalogQueries = [];
      let catalogLookupFailure = false;
      let failCounts = new Set(),
        malformedCounts = new Set(),
        countsDelay = 0,
        apiDelay = 0;
      const create = (index, status = ['complete', 'failed', 'processing'][index % 3]) => ({
        id: uuid(index),
        submitted_at: new Date(Date.UTC(2026, 10, 1, 0, index)),
        catalog_type: ['SLCItem', 'SLCToolsCatalog', 'DatasetCatalog', null][index % 4],
        status,
        total: index * 10,
        processed: index * 10 - 1,
        saved: index,
        updated: 0,
      });
      const reset = (count = 67) => {
        jobs.splice(0, jobs.length, ...Array.from({ length: count }, (_, index) => create(index + 1)));
        findings.splice(
          0,
          findings.length,
          ...[1, 2, 3].map((id) => ({
            id,
            job_id: uuid(id),
            job: { id: uuid(id) },
            persistentID: `urn:fixture:${id}`,
            property: 'protocol',
            constraints: { MissingProtocol: { severity: 'error', message: 'Protocol is missing' } },
          })),
        );
        failCounts.clear();
        malformedCounts.clear();
        removed.length = 0;
      };
      reset();
      slc_item_catalog.find = async (options) => {
        catalogQueries.push(options);
        assert.deepEqual(options.select, { id: true, persistentID: true, title: true });
        assert.ok(options.take <= 500);
        if (catalogLookupFailure) throw new Error('Fixture title lookup unavailable');
        return catalogRows
          .filter((row) => options.where.persistentID.value.includes(row.persistentID))
          .slice(0, options.take)
          .map((row) => Object.assign(new slc_item_catalog(), row));
      };
      slc_item_catalog.findOneBy = async ({ id }) => {
        const row = catalogRows.find((item) => item.id === id);
        return row ? Object.assign(new slc_item_catalog(), row) : null;
      };
      const equal = (actual, expected) => {
        if (expected?.type === 'like') return String(actual).includes(expected.value.slice(1, -1));
        if (expected?.type === 'in') return expected.value.some((value) => String(actual) === String(value));
        if (expected?.type === 'raw') return String(actual) === String(expected.objectLiteralParameters.value);
        return String(actual) === String(expected);
      };
      for (const [model, storage] of [
        [ValidationJob, jobs],
        [ValidationJobConstraint, findings],
      ]) {
        const matches = (where = {}) =>
          storage.filter((row) => Object.entries(where).every(([key, value]) => equal(row[key], value)));
        model.find = async (options = {}) => {
          queries.push({ model: model.name, ...options });
          const [key, direction] = Object.entries(options.order || { id: 'ASC' })[0];
          const result = matches(options.where)
            .sort((a, b) => {
              const left = a[key],
                right = b[key];
              const difference =
                left instanceof Date
                  ? left - right
                  : String(left).localeCompare(String(right), undefined, { numeric: true });
              return difference * (direction === 'DESC' ? -1 : 1);
            })
            .slice(options.skip || 0, (options.skip || 0) + (options.take || storage.length));
          if (apiDelay && options.take !== 1) await new Promise((done) => setTimeout(done, apiDelay));
          return result.map((row) => Object.assign(new model(), row));
        };
        model.count = async (options = {}) => matches(options.where).length;
        model.findOneBy = async (where) => {
          const row = matches(where)[0];
          return row ? Object.assign(new model(), row) : null;
        };
        model.findBy = async (where) => matches(where).map((row) => Object.assign(new model(), row));
      }
      ValidationJob.prototype.remove = async function () {
        removed.push(this.id);
        const index = jobs.findIndex((row) => row.id === this.id);
        assert.ok(index >= 0);
        jobs.splice(index, 1);
        return this;
      };
      ValidationJobConstraint.prototype.remove = async function () {
        removed.push(this.id);
        const index = findings.findIndex((row) => row.id === this.id);
        assert.ok(index >= 0);
        findings.splice(index, 1);
        return this;
      };
      let admin;
      const buildRouter = AdminJSExpress.buildRouter;
      AdminJSExpress.buildRouter = (configured) => {
        admin = configured;
        return express.Router();
      };
      try {
        (await import('../src/admin-panel/adminjs-setup.ts')).setup();
      } finally {
        AdminJSExpress.buildRouter = buildRouter;
      }
      const resource = admin.findResource('ValidationJob'),
        api = new ApiController({ admin });
      await t.test(
        'only presentation changes; native handlers and permissions remain for jobs and constraints',
        async () => {
          assert.deepEqual(
            resource
              .decorate()
              .getListProperties()
              .map((property) => property.name()),
            ['catalog_type', 'submitted_at', 'status', 'processed', 'saved', 'updated'],
          );
          assert.equal(resource.decorate().actions.list.action.component, 'SpliceResourceList');
          for (const action of ['list', 'show', 'delete', 'bulkDelete', 'new', 'edit'])
            assert.equal(resource.decorate().actions[action].action.handler, AdminJS.ACTIONS[action].handler);
          for (const action of ['new', 'edit'])
            assert.equal(resource.decorate().actions[action].isAccessible({}), false);
          for (const action of ['delete', 'bulkDelete'])
            assert.equal(resource.decorate().actions[action].isAccessible({}), true);
          assert.equal(
            admin.findResource('ValidationJobConstraint').decorate().actions.list.action.component,
            'SpliceResourceList',
          );
          for (const name of ['OntologyClasses', 'OntologyRelations', 'OntologyAliases', 'ItemClassification'])
            assert.equal(admin.findResource(name).decorate().actions.list.action.component, undefined);
          const response = await api.resourceAction(
            { params: { resourceId: 'ValidationJob', action: 'list' }, method: 'get', query: {} },
            {},
          );
          assert.equal(response.meta.perPage, 25);
          assert.equal(response.meta.direction, 'desc');
          assert.equal(response.meta.sortBy, 'submitted_at');
          assert.equal(response.records[0].id, uuid(67));
          assert.equal(response.records[0].params.url, `/review/${uuid(67)}`);
          const shown = await api.recordAction(
            {
              params: { resourceId: 'ValidationJob', recordId: uuid(67), action: 'show' },
              method: 'get',
              headers: { host: 'localhost', 'x-forwarded-host': 'invalid.test' },
            },
            {},
          );
          assert.equal(shown.record.params.id, uuid(67));
          assert.equal(shown.record.params.url, `/review/${uuid(67)}`);
          assert.equal(AppDataSource.isInitialized, false);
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
        next();
      });
      app.use(express.static(resolve('src/public')));
      app.use('/admin', checkRole('admin'));
      app.get('/admin/api/resources/ValidationJob/actions/list', async (req, res, next) => {
        if (req.query.perPage === '1') {
          const key = req.query['filters.status'] || 'retained';
          if (countsDelay) await new Promise((done) => setTimeout(done, countsDelay));
          if (failCounts.has(key))
            return res.status(503).json({ notice: { type: 'error', message: 'Fixture unavailable' } });
          if (malformedCounts.has(key)) return res.json({ meta: { total: -1 } });
        }
        next();
      });
      router.use(formidable());
      buildAssets({ admin, router, assets: Router.assets, routes: Router.routes });
      buildRoutes({ admin, router, routes: Router.routes });
      app.use('/admin', router);
      app.get('/review/:uuid', (req, res) => {
        reviews.push(req.params.uuid);
        res.send(`Review fixture ${req.params.uuid}`);
      });
      app.use((error, req, res, next) => res.status(500).json({ message: 'Fixture request failed' }));
      server = await new Promise((done) => {
        const listener = app.listen(0, '127.0.0.1', () => done(listener));
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      await t.test(
        'existing administrator middleware still rejects anonymous and non-admin list/count requests',
        async () => {
          const before = queries.length;
          const catalogBefore = catalogQueries.length;
          for (const role of ['anonymous', 'contributor'])
            for (const path of [
              listPath,
              '/admin/api/resources/ValidationJob/actions/list?perPage=1',
              '/admin/resources/ValidationJobConstraint',
              '/admin/api/resources/ValidationJobConstraint/actions/list',
            ]) {
              const response = await fetch(base + path, { headers: { 'x-fixture-role': role } });
              assert.equal(response.status, role === 'anonymous' ? 401 : 403);
            }
          assert.equal(queries.length, before);
          assert.equal(catalogQueries.length, catalogBefore);
        },
      );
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
          () =>
            document.querySelector('[data-css="ValidationJob-list-table-wrapper"]')?.getAttribute('aria-busy') ===
            'false',
        );
      const countsReady = () =>
        page.waitForFunction(() =>
          [...document.querySelectorAll('.splice-admin-job-summary-card p')].every(
            (node) => node.textContent !== 'Loading…',
          ),
        );
      const open = async (query = '') => {
        await page.goto(base + listPath + query, { waitUntil: 'networkidle0' });
        await ready();
        await countsReady();
      };
      const cardValues = () =>
        page.$$eval('.splice-admin-job-summary-card p', (nodes) => nodes.map((node) => node.textContent));
      const byText = (selector, text) => page.locator(`${selector}::-p-text(${text})`).click();
      await page.setViewport({ width: 1440, height: 1100 });
      await t.test('global cards use native list metadata and exact status filters, never page rows', async () => {
        reset();
        const start = requests.length;
        await open('?page=2&perPage=10&filters.catalog_type=DatasetCatalog');
        assert.deepEqual(await cardValues(), [
          String(jobs.length),
          String(jobs.filter((job) => job.status === 'complete').length),
          String(jobs.filter((job) => job.status === 'failed').length),
        ]);
        const calls = requests
          .slice(start)
          .filter(
            (request) =>
              request.path === '/admin/api/resources/ValidationJob/actions/list' && request.query.perPage === '1',
          );
        assert.ok(calls.length >= 3);
        for (const call of calls) {
          assert.equal(call.method, 'GET');
          assert.equal(call.query.page, '1');
          assert.deepEqual(
            Object.keys(call.query).sort(),
            call.query['filters.status'] ? ['filters.status', 'page', 'perPage'] : ['page', 'perPage'],
          );
        }
        assert.deepEqual(
          new Set(calls.map((request) => request.query['filters.status'] || 'retained')),
          new Set(['retained', 'complete', 'failed']),
        );
        assert.match(
          await page.$eval('.splice-admin-job-count-note', (node) => node.textContent),
          /In-memory, lost, and deleted/,
        );
        assert.match(
          await page.$eval('.splice-admin-job-complete-note', (node) => node.textContent),
          /does not mean every record passed validation/,
        );
      });
      await t.test('columns, newest-first ordering, stored statuses, fractions and mixed catalog names', async () => {
        reset(6);
        jobs[0].status = 'queued';
        jobs[0].catalog_type = 'LegacyCatalog';
        jobs[0].processed = 0;
        jobs[0].total = 0;
        await open();
        assert.equal(await page.$eval('h1', (node) => node.textContent), 'Validation Jobs');
        assert.equal(
          await page.$eval('.splice-admin-list-heading p', (node) => node.textContent),
          'Review catalog submissions and their processing results.',
        );
        assert.deepEqual(
          await page.$$eval('thead th:not(:first-child)', (nodes) => nodes.map((node) => node.textContent.trim())),
          ['#', 'Catalog', 'Submitted', 'Status', 'Processed', 'Saved', 'Updated', 'Action'],
        );
        assert.equal(await page.$eval('tbody [data-id]', (node) => node.dataset.id), uuid(6));
        for (const job of jobs) {
          assert.equal(
            await page.$eval(`[data-id="${job.id}"] .splice-admin-job-status`, (node) => node.textContent),
            job.status,
          );
          assert.equal(
            await page.$eval(`[data-id="${job.id}"] [data-property-name="processed"]`, (node) =>
              node.textContent.trim(),
            ),
            `${job.processed}/${job.total}`,
          );
          assert.equal(
            await page.$eval(`[data-id="${job.id}"] [data-property-name="catalog_type"]`, (node) =>
              node.textContent.trim(),
            ),
            jobCatalogName(job.catalog_type),
          );
        }
        for (const [status, color] of [
          ['complete', 'rgb(13, 110, 253)'],
          ['failed', 'rgb(180, 35, 50)'],
          ['processing', 'rgb(131, 86, 0)'],
        ])
          assert.equal(
            await page.$eval(`.splice-admin-job-status-${status}`, (node) => getComputedStyle(node).color),
            color,
          );
        await page.screenshot({ path: `${artifacts}/validation-jobs-statuses-1440.png`, fullPage: true });
        assert.equal(await page.$('.splice-admin-list-actions [data-testid="action-new"]'), null);
        assert.equal(await page.$('[data-testid="catalog-record-delete"]'), null);
      });
      await t.test('unavailable and malformed counts are independent, retryable and distinct from zero', async () => {
        for (const failed of ['retained', 'complete', 'failed']) {
          reset();
          failCounts.add(failed);
          await open();
          const expected = [
            String(jobs.length),
            String(jobs.filter((job) => job.status === 'complete').length),
            String(jobs.filter((job) => job.status === 'failed').length),
          ];
          expected[['retained', 'complete', 'failed'].indexOf(failed)] = 'Unavailable';
          assert.deepEqual(await cardValues(), expected);
          failCounts.clear();
          await byText('.splice-admin-job-summary button', 'Refresh counts');
          await page.waitForFunction(() =>
            [...document.querySelectorAll('.splice-admin-job-summary-card p')].every(
              (node) => !['Loading…', 'Unavailable'].includes(node.textContent),
            ),
          );
          assert.ok(!(await cardValues()).includes('Unavailable'));
        }
        reset(0);
        malformedCounts.add('failed');
        await open();
        assert.deepEqual(await cardValues(), ['0', '0', 'Unavailable']);
        malformedCounts.clear();
        await byText('.splice-admin-job-summary button', 'Refresh counts');
        await page.waitForFunction(() =>
          [...document.querySelectorAll('.splice-admin-job-summary-card p')].every((node) => node.textContent === '0'),
        );
        assert.deepEqual(await cardValues(), ['0', '0', '0']);
      });
      await t.test(
        'Show retains the complete UUID; findings filter by job_id; review uses a relative route',
        async () => {
          reset();
          await open();
          const id = uuid(67);
          await page.click(`[data-id="${id}"] summary`);
          assert.deepEqual(
            await page.$$eval(`[data-id="${id}"] .splice-admin-row-action-links a`, (nodes) =>
              nodes.map((node) => node.textContent.trim()),
            ),
            ['View Job', 'View Findings', 'Review Submission', 'Delete'],
          );
          assert.equal(
            await page.$eval(`[data-id="${id}"] [data-testid="job-review"]`, (node) => node.getAttribute('href')),
            `/review/${id}`,
          );
          await page.click(`[data-id="${id}"] .splice-admin-row-action-links [data-testid="action-show"]`);
          await page.waitForSelector('[data-testid="property-show-id"]');
          assert.ok((await page.$eval('[data-testid="property-show-id"]', (node) => node.textContent)).includes(id));
          assert.match(
            await page.$eval('[data-testid="property-show-url"]', (node) => node.textContent),
            new RegExp(`/review/${id}`),
          );
          await page.evaluate(() => {
            window.__copiedJobValues = [];
            Object.defineProperty(navigator, 'clipboard', {
              configurable: true,
              value: {
                writeText: async (value) => {
                  window.__copiedJobValues.push(value);
                },
              },
            });
          });
          await page.click('[data-property="id"] .splice-content-url-copy');
          await page.click('[data-property="url"] .splice-content-url-copy');
          assert.deepEqual(await page.evaluate(() => window.__copiedJobValues), [id, `${base}/review/${id}`]);
          assert.equal(await page.$eval('[data-property="id"] dt', (node) => node.textContent), 'ID');
          assert.equal(await page.$eval('[data-property="url"] dt', (node) => node.textContent), 'URL');
          await Promise.all([page.waitForNavigation(), page.click('[data-property="url"] a')]);
          assert.equal(new URL(page.url()).pathname, `/review/${id}`);
          assert.equal(reviews.at(-1), id);
          await open('?sortBy=submitted_at&direction=asc');
          await page.click(`[data-id="${uuid(1)}"] summary`);
          await page.click(`[data-id="${uuid(1)}"] [data-testid="job-findings"]`);
          await page.waitForFunction(() => location.pathname === '/admin/resources/ValidationJobConstraint');
          await page.waitForSelector('[data-css="ValidationJobConstraint-list-table-wrapper"][aria-busy="false"]');
          assert.equal(new URL(page.url()).searchParams.get('filters.job_id'), uuid(1));
          assert.deepEqual(await page.$$eval('tbody [data-id]', (nodes) => nodes.map((node) => node.dataset.id)), [
            '1',
          ]);
          assert.ok(queries.some((query) => query.model === 'ValidationJobConstraint' && query.where?.job_id));
          await open();
          await page.click(`[data-id="${id}"] summary`);
          await Promise.all([page.waitForNavigation(), page.click(`[data-id="${id}"] [data-testid="job-review"]`)]);
          assert.equal(new URL(page.url()).pathname, `/review/${id}`);
          assert.equal(reviews.at(-1), id);
        },
      );
      await t.test('pagination, page sizes, filters and continuous row numbering use the native API', async () => {
        reset();
        apiDelay = 150;
        try {
          await open();
          await byText('.splice-admin-list-pages button', 'Next ›');
          await ready();
          assert.equal(await page.$eval('tbody [data-row-number]', (node) => node.textContent), '26');
          await byText('.splice-admin-list-pages button', 'Last »');
          await ready();
          assert.equal(await page.$$eval('tbody [data-id]', (nodes) => nodes.length), 17);
          await byText('.splice-admin-list-pages button', '« First');
          await ready();
          await page.select('select[aria-label="Rows per page"]', '10');
          await ready();
          assert.equal(await page.$$eval('tbody [data-id]', (nodes) => nodes.length), 10);
          await page.click('[data-css="ValidationJob-filter-button"]');
          await page.waitForSelector('input[name="filter-catalog_type"]', { visible: true });
          await page.type('input[name="filter-catalog_type"]', 'DatasetCatalog');
          await page.locator('[data-css="ValidationJob-filter-drawer-button-apply"]').click();
          await ready();
          await countsReady();
          assert.equal(new URL(page.url()).searchParams.get('perPage'), '10');
          assert.ok(
            await page.$$eval('tbody [data-property-name="catalog_type"]', (nodes) =>
              nodes.every((node) => node.textContent.trim() === 'Dataset'),
            ),
          );
          assert.equal((await cardValues())[0], '67');
        } finally {
          apiDelay = 0;
        }
      });
      await t.test('native individual and bulk deletion remain authorized and refresh the global counts', async () => {
        reset(11);
        await open('?page=2&perPage=10');
        const id = uuid(1); // newest first: last page contains the oldest job.
        await page.click(`[data-id="${id}"] summary`);
        await page.click(`[data-id="${id}"] [data-testid="action-delete"]`);
        await page.screenshot({ path: `${artifacts}/validation-jobs-native-delete-1440.png`, fullPage: true });
        await page.waitForSelector('dialog[open] .splice-admin-delete-confirm:not(:disabled)');
        await page.click('dialog .splice-admin-delete-confirm');
        await page.waitForFunction(
          () =>
            !document.querySelector('[data-css="ValidationJob-list-table-wrapper"]') ||
            document.querySelectorAll('tbody [data-id]').length === 10,
        );
        await ready();
        await page.waitForFunction(
          () => document.querySelector('.splice-admin-job-summary-card p')?.textContent === '10',
        );
        assert.equal(jobs.length, 10);
        assert.deepEqual(removed, [id]);
        assert.equal((await cardValues())[0], '10');
        assert.equal(new URL(page.url()).searchParams.get('page'), '1');
        await page.click('tbody input[type="checkbox"]');
        await page.waitForSelector('caption [data-testid="action-bulkDelete"]');
        await page.click('caption [data-testid="action-bulkDelete"]');
        await page.waitForSelector('dialog[open] .splice-admin-delete-confirm:not(:disabled)');
        await page.click('dialog .splice-admin-delete-confirm');
        await page.waitForFunction(() => document.querySelectorAll('tbody [data-id]').length === 9);
        await ready();
        await page.waitForFunction(
          () => document.querySelector('.splice-admin-job-summary-card p')?.textContent === '9',
        );
        assert.equal(jobs.length, 9);
        assert.equal((await cardValues())[0], '9');
        assert.ok(requests.some((request) => request.method === 'POST' && request.path.endsWith('/bulk/bulkDelete')));
        assert.ok(
          !requests.some(
            (request) => request.method === 'POST' && /^\/(catalog|toolcatalog|datasetcatalog)\//.test(request.path),
          ),
        );
      });
      const constraintPath = '/admin/resources/ValidationJobConstraint';
      const constraintsReady = () =>
        page.waitForSelector('[data-css="ValidationJobConstraint-list-table-wrapper"][aria-busy="false"]');
      const openConstraints = async (query = '') => {
        await page.goto(base + constraintPath + query, { waitUntil: 'networkidle0' });
        await constraintsReady();
      };
      const resetConstraints = (count = 61) => {
        reset(4);
        findings.splice(
          0,
          findings.length,
          ...Array.from({ length: count }, (_, index) => ({
            id: 701 + index,
            job_id: uuid(index < 57 ? 1 : 2),
            job: { id: uuid(index < 57 ? 1 : 2) },
            persistentID: `https://example.test/historical-catalog/long-record-reference-${index + 1}-original-persistent-id`,
            property: ['persistentID', 'resource_url', 'platform_name'][index % 3],
            constraints: {
              required: { message: 'A record reference is required.', severity: 'error' },
              protocol: { message: 'Review the stored URL protocol.', severity: 'warning' },
              duplicate: { message: 'This record was already present at submission time.', severity: 'notice' },
            },
          })),
        );
        catalogLookupFailure = false;
        catalogRows.splice(
          0,
          catalogRows.length,
          ...findings
            .filter((row, index) => index % 3 === 0)
            .map((row, index) => ({
              id: 9001 + index,
              persistentID: row.persistentID,
              title: ['Binary Search Tree Exercise', 'Introduction to Arrays', 'Graph Traversal Practice'][index % 3],
            })),
        );
      };
      await t.test(
        'Constraints native handlers, metadata, permissions, default page size and full ID access remain',
        async () => {
          resetConstraints();
          const constraints = admin.findResource('ValidationJobConstraint');
          assert.deepEqual(
            constraints
              .decorate()
              .getListProperties()
              .map((property) => property.name()),
            ['id', 'persistentID', 'property', 'constraints', 'job_id'],
          );
          for (const action of ['list', 'show', 'delete', 'bulkDelete', 'new', 'edit'])
            assert.equal(constraints.decorate().actions[action].action.handler, AdminJS.ACTIONS[action].handler);
          for (const action of ['new', 'edit'])
            assert.equal(constraints.decorate().actions[action].isAccessible({}), false);
          for (const action of ['delete', 'bulkDelete'])
            assert.equal(constraints.decorate().actions[action].isAccessible({}), true);
          const response = await api.resourceAction(
            { params: { resourceId: 'ValidationJobConstraint', action: 'list' }, method: 'get', query: {} },
            {},
          );
          assert.equal(response.meta.perPage, 25);
          await page.setViewport({ width: 1440, height: 1100 });
          await openConstraints();
          assert.equal(await page.$eval('h1', (node) => node.textContent), 'Validation Constraints');
          assert.equal(
            await page.$eval('.splice-admin-list-heading p', (node) => node.textContent),
            'Review validation findings recorded during catalog submissions.',
          );
          assert.deepEqual(
            await page.$$eval('thead th:not(:first-child)', (nodes) => nodes.map((node) => node.textContent.trim())),
            ['#', 'ID', 'Record', 'Property', 'Findings', 'Job', 'Action'],
          );
          assert.equal(await page.$eval('tbody [data-id]', (node) => node.dataset.id), '701');
          assert.equal(await page.$eval('tbody [data-row-number]', (node) => node.textContent), '1');
          assert.equal(await page.$('.splice-admin-list-actions [data-testid="action-new"]'), null);
          assert.equal(await page.$('[data-testid="action-edit"]'), null);
          const reference = findings[0].persistentID;
          assert.equal(
            await page.$eval('[data-id="701"] [data-property-name="persistentID"] a', (node) => node.title),
            reference,
          );
          assert.equal(
            await page.$eval('[data-id="701"] [data-property-name="persistentID"] a', (node) => node.textContent),
            'Binary Search Tree Exercise',
          );
          await page.click('[data-id="701"] summary');
          await page.click('[data-id="701"] [data-testid="action-show"]');
          await page.waitForSelector('[data-testid="property-show-persistentID"]');
          assert.equal(
            await page.$eval('[data-testid="property-show-persistentID"] .splice-content-url a', (node) =>
              node.getAttribute('href'),
            ),
            reference,
          );
          assert.ok((await page.$eval('[data-testid="property-show-id"]', (node) => node.textContent)).includes('701'));
        },
      );
      await t.test(
        'Constraints render multiple real findings, unknown severities and malformed historical values safely',
        async () => {
          resetConstraints(8);
          findings[1].constraints = {
            old: 'Legacy plain message',
            unknown: { message: '<script>window.injected=true</script>', severity: 'critical' },
            absent: { message: 'Severity was not stored' },
          };
          findings[2].constraints = '{broken json';
          findings[3].constraints = null;
          findings[4].constraints = { malformed: { different: 42 }, empty: { severity: 'warning' } };
          findings[5].constraints = [{ message: 'Array message', severity: 'notice' }, { message: 'Missing severity' }];
          findings[6].job_id = null;
          findings[6].persistentID = null;
          findings[7].constraints = {};
          await openConstraints();
          assert.equal(
            await page.$$eval('[data-id="701"] .splice-admin-constraint-findings li', (nodes) => nodes.length),
            3,
          );
          for (const [severity, color] of [
            ['error', 'rgb(180, 35, 50)'],
            ['warning', 'rgb(131, 86, 0)'],
            ['notice', 'rgb(13, 110, 253)'],
          ])
            assert.equal(
              await page.$eval(`.splice-admin-finding-${severity}`, (node) => getComputedStyle(node).color),
              color,
            );
          assert.equal(
            await page.$eval('[data-id="701"] [data-property-name="property"]', (node) => node.textContent),
            'Persistent ID',
          );
          assert.ok(
            (
              await page.$eval('[data-id="702"] .splice-admin-constraint-findings', (node) => node.textContent)
            ).includes('critical'),
          );
          assert.ok(
            (
              await page.$eval('[data-id="702"] .splice-admin-constraint-findings', (node) => node.textContent)
            ).includes('Severity not recorded'),
          );
          assert.equal(await page.evaluate(() => window.injected), undefined);
          assert.equal(
            await page.$eval('[data-id="703"] .splice-admin-finding-message', (node) => node.textContent),
            '{broken json',
          );
          for (const id of ['704', '708'])
            assert.equal(
              await page.$eval(`[data-id="${id}"] .splice-admin-constraint-empty`, (node) => node.textContent),
              'No findings recorded',
            );
          assert.equal(
            await page.$$eval('[data-id="706"] .splice-admin-constraint-findings li', (nodes) => nodes.length),
            2,
          );
          await page.click('[data-id="707"] summary');
          assert.equal(await page.$('[data-id="707"] [data-testid="constraint-job"]'), null);
          await page.keyboard.press('Escape');
        },
      );
      await t.test(
        'page batch titles use verified Content identities, fall back for missing records, and degrade safely on failure',
        async () => {
          resetConstraints(8);
          findings[4].persistentID = null;
          catalogRows.push({ id: 9010, persistentID: findings[2].persistentID, title: '' });
          const before = catalogQueries.length;
          await openConstraints();
          assert.equal(catalogQueries.length - before, 1, 'one batch, not a request/query per row');
          assert.equal(catalogQueries.at(-1).take, 7);
          assert.equal(
            await page.$eval('[data-id="701"] [data-property-name="persistentID"] a', (node) =>
              node.getAttribute('href'),
            ),
            '/admin/resources/slc_item_catalog/records/9001/show',
          );
          assert.equal(await page.$('[data-id="702"] [data-property-name="persistentID"] a'), null);
          assert.ok(
            (
              await page.$eval('[data-id="702"] [data-property-name="persistentID"]', (node) => node.textContent)
            ).includes('…'),
          );
          assert.equal(
            await page.$eval('[data-id="705"] [data-property-name="persistentID"]', (node) => node.textContent),
            'Unknown record',
          );
          assert.equal(
            await page.$eval('[data-id="703"] [data-property-name="persistentID"] a', (node) =>
              node.getAttribute('href'),
            ),
            '/admin/resources/slc_item_catalog/records/9010/show',
          );
          await page.click('[data-id="701"] [data-property-name="persistentID"] a');
          await page.waitForSelector('[data-testid="property-show-title"]');
          assert.ok(
            (await page.$eval('[data-testid="property-show-title"]', (node) => node.textContent)).includes(
              'Binary Search Tree Exercise',
            ),
          );
          catalogLookupFailure = true;
          await openConstraints();
          assert.ok(await page.$('.splice-admin-catalog-lookup-note'));
          assert.equal(await page.$('tbody [data-property-name="persistentID"] a'), null);
          assert.equal(await page.$$eval('tbody [data-id]', (nodes) => nodes.length), 8);
          catalogLookupFailure = false;
          await openConstraints();
          assert.equal(await page.$('.splice-admin-catalog-lookup-note'), null);
          assert.ok(await page.$('[data-id="701"] [data-property-name="persistentID"] a'));
        },
      );
      await t.test(
        'long previews stay within three lines; full messages expand by keyboard and native Show retains every finding',
        async () => {
          resetConstraints(3);
          const message =
            (
              'The stored submission requires review. ' +
              'This complete original finding must remain available without rewriting its content. '
            ).repeat(12) + '\nOriginal final line.';
          findings[0].constraints.required.message = message;
          findings[1].constraints = {
            reference: { message: 'The historical record no longer exists in the catalog.', severity: 'warning' },
          };
          findings[2].constraints = { protocol: { message: 'Review this stored protocol value.', severity: 'notice' } };
          const historical = structuredClone(findings);
          await page.setViewport({ width: 1440, height: 1100 });
          await openConstraints();
          const selector = '[data-id="701"] .splice-admin-finding-message';
          const measured = await page.$eval(selector, (node) => ({
            height: node.getBoundingClientRect().height,
            lineHeight: parseFloat(getComputedStyle(node).lineHeight),
            clamp: getComputedStyle(node).webkitLineClamp,
            text: node.textContent,
          }));
          assert.ok(measured.height <= measured.lineHeight * 3 + 1);
          assert.equal(measured.clamp, '3');
          assert.equal(measured.text, message);
          assert.equal(
            await page.$$eval('[data-id="701"] .splice-admin-constraint-findings li', (nodes) => nodes.length),
            3,
          );
          assert.equal(
            await page.$$eval('[data-id="701"] .splice-admin-finding-expand', (nodes) => nodes.length),
            1,
            'short findings do not add redundant buttons',
          );
          await page.focus('[data-id="701"] .splice-admin-finding-expand');
          await page.keyboard.press('Enter');
          assert.equal(
            await page.$eval('[data-id="701"] .splice-admin-finding-expand', (node) =>
              node.getAttribute('aria-expanded'),
            ),
            'true',
          );
          assert.ok(
            await page.$eval(selector, (node, height) => node.getBoundingClientRect().height > height, measured.height),
          );
          assert.equal(new URL(page.url()).pathname, constraintPath);
          await page.keyboard.press('Enter');
          assert.equal(
            await page.$eval('[data-id="701"] .splice-admin-finding-expand', (node) =>
              node.getAttribute('aria-expanded'),
            ),
            'false',
          );
          await mkdir('/private/tmp/splice-constraints-refinements', { recursive: true });
          for (const width of [1440, 390]) {
            await page.setViewport({ width, height: 1100 });
            await page.$eval(
              '.splice-admin-list-table',
              (node, value) => (node.scrollLeft = value),
              width < 768 ? 400 : 0,
            );
            await page.screenshot({
              path: `/private/tmp/splice-constraints-refinements/constraints-preview-${width}.png`,
              fullPage: true,
            });
          }
          await page.setViewport({ width: 1440, height: 1100 });
          await page.$eval('.splice-admin-list-table', (node) => (node.scrollLeft = node.scrollWidth));
          await page.click('[data-id="701"] summary');
          await page.click('[data-id="701"] [data-testid="action-show"]');
          await page.waitForSelector('[data-testid="property-show-constraints"] .splice-admin-finding-message');
          for (const width of [1440, 390]) {
            await page.setViewport({ width, height: 1100 });
            assert.equal(
              await page.$eval(
                '[data-testid="property-show-constraints"] .splice-admin-finding-message',
                (node) => node.textContent,
              ),
              message,
            );
            assert.equal(
              await page.$$eval(
                '[data-testid="property-show-constraints"] .splice-admin-constraint-findings li',
                (nodes) => nodes.length,
              ),
              3,
            );
            assert.equal(await page.$('[data-testid="property-show-constraints"] .splice-admin-finding-preview'), null);
            assert.equal(await page.$('[data-testid="property-show-constraints"] .splice-admin-finding-expand'), null);
            assert.equal(
              await page.$eval('[data-testid="property-show-persistentID"] .splice-content-url a', (node) =>
                node.getAttribute('href'),
              ),
              historical[0].persistentID,
            );
            const height = await page.$eval('[data-css="app-content"]', (node) => node.scrollHeight);
            await page.setViewport({ width, height: Math.max(height, 1100) });
            await page.screenshot({
              path: `/private/tmp/splice-constraints-refinements/constraints-details-${width}.png`,
              fullPage: true,
            });
          }
          assert.deepEqual(findings, historical, 'presentation never changes original validation data');
        },
      );
      await t.test(
        'Stored Findings Show cards use actual rules, accurate counts, complete messages and safe copyable URLs',
        async () => {
          resetConstraints(1);
          const row = findings[0],
            originalRow = structuredClone(findings[0]);
          const pid = `https://example.test/records/${'complete-persistent-id-'.repeat(22)}?literal=one%20two#original`;
          row.persistentID = pid;
          row.property = 'persistentID';
          const { validate } = await import('class-validator');
          const originalRepository = slc_item_catalog.getRepository,
            originalFetch = globalThis.fetch;
          let duplicate, required, reachable;
          try {
            slc_item_catalog.getRepository = () => ({ findOne: async () => ({ persistentID: pid }) });
            globalThis.fetch = async () => ({ ok: true });
            const entity = Object.assign(new slc_item_catalog(), {
              persistentID: pid,
              catalog_type: 'SLCItem',
              title: 'Rule fixture',
              platform_name: 'Fixture',
              iframe_url: pid,
              description: 'Actual validator fixture',
              author: [],
              institution: [],
              keywords: [],
              features: [],
              programming_language: [],
              natural_language: [],
              protocol: [],
              protocol_url: [],
            });
            const validFindings = await validate(entity);
            const duplicateError = validFindings.find((error) => error.property === 'persistentID');
            duplicate = {
              message: duplicateError.constraints.duplicate,
              severity: duplicateError.contexts.duplicate.severity,
            };
            assert.equal(duplicate.message, `existing record with persistentID "${pid}" was updated`);
            assert.equal(duplicate.severity, 'notice');
            entity.title = '';
            globalThis.fetch = async () => ({ ok: false });
            const invalidFindings = await validate(entity);
            const requiredError = invalidFindings.find((error) => error.property === 'title');
            const reachableError = invalidFindings.find((error) => error.property === 'iframe_url');
            required = {
              message: requiredError.constraints.isNotEmpty,
              severity: requiredError.contexts.isNotEmpty.severity,
            };
            reachable = {
              message: reachableError.constraints.reachable,
              severity: reachableError.contexts.reachable.severity,
            };
            assert.equal(required.severity, 'error');
            assert.equal(reachable.severity, 'warning');
          } finally {
            slc_item_catalog.getRepository = originalRepository;
            globalThis.fetch = originalFetch;
          }
          const directory = '/private/tmp/splice-stored-findings-review';
          await mkdir(directory, { recursive: true });
          const show = async () => {
            await page.goto(base + `${constraintPath}/records/701/show`, { waitUntil: 'networkidle0' });
            await page.waitForSelector('.splice-admin-stored-findings');
          };
          const neighboringCards = () =>
            page.$$eval('[data-section="basic"], [data-section="job"]', (cards) => cards.map((card) => card.outerHTML));
          const postsBefore = requests.filter((request) => request.method === 'POST').length;
          const examples = [
            ['duplicate-update', { duplicate }, '1 stored finding'],
            ['warning', { reachable }, '1 stored finding'],
            ['error', { isNotEmpty: required }, '1 stored finding'],
            [
              'multiple',
              {
                isNotEmpty: required,
                reachable,
                duplicate,
                customRule: { message: 'Unknown rule, preserved verbatim.', severity: 'critical' },
                incomplete: { severity: 'warning' },
              },
              '5 stored findings',
            ],
            [
              'duplicate-no-update',
              { duplicate: { message: 'This record was already present at submission time.', severity: 'notice' } },
              '1 stored finding',
            ],
            ['empty', {}, '0 stored findings'],
          ];
          try {
            for (const width of [1440, 390, 320]) {
              await page.setViewport({ width, height: 1100 });
              row.constraints = { duplicate };
              await show();
              const neighbors = await neighboringCards();
              for (const [name, values, count] of examples) {
                row.constraints = values;
                await show();
                assert.deepEqual(
                  await neighboringCards(),
                  neighbors,
                  'Record Information and Associated Job markup stays unchanged',
                );
                assert.equal(
                  await page.$eval('.splice-admin-stored-findings-count', (node) => node.textContent.trim()),
                  count,
                );
                assert.equal(await page.$('[data-section="findings"] dt'), null);
                assert.equal(await page.$('[data-section="findings"] dl'), null);
                assert.equal(
                  await page.$$eval('.splice-admin-stored-findings li', (nodes) => nodes.length),
                  Object.keys(values).length,
                );
                assert.equal(
                  await page.$eval('[data-css="app-content"]', (node) => node.scrollWidth > node.clientWidth),
                  false,
                );
                assert.equal(await page.$('.splice-content-url-full'), null);
                const colors = await page.$$eval(
                  '.splice-admin-stored-findings .splice-admin-finding-severity',
                  (nodes) =>
                    nodes.map((node) => ({
                      tone:
                        ['error', 'warning', 'notice'].find((tone) =>
                          node.classList.contains(`splice-admin-finding-${tone}`),
                        ) || 'unknown',
                      color: getComputedStyle(node).color,
                    })),
                );
                for (const badge of colors)
                  assert.equal(
                    badge.color,
                    {
                      error: 'rgb(180, 35, 50)',
                      warning: 'rgb(131, 86, 0)',
                      notice: 'rgb(13, 110, 253)',
                      unknown: 'rgb(83, 96, 113)',
                    }[badge.tone],
                  );
                if (width !== 320) {
                  const viewport = page.viewport();
                  await page.$eval('[data-css="app-content"]', (node) => {
                    node.scrollTop = 0;
                  });
                  const height = await page.$eval('[data-css="app-content"]', (node) => node.scrollHeight);
                  await page.setViewport({ width, height: Math.min(9000, Math.max(viewport.height, height + 110)) });
                  await page.screenshot({
                    path: join(directory, `${name}-${width === 1440 ? 'desktop' : 'mobile'}.png`),
                    fullPage: true,
                  });
                  await page.setViewport(viewport);
                  await page.waitForSelector('.splice-admin-stored-findings');
                }
                if (name === 'duplicate-update') {
                  assert.equal(
                    await page.$eval('.splice-admin-stored-finding-heading h3', (node) => node.textContent),
                    'Existing record updated',
                  );
                  assert.equal(
                    await page.$eval('.splice-admin-stored-finding-summary', (node) => node.textContent),
                    'A record with the same Persistent ID already existed and was updated.',
                  );
                  assert.equal(
                    await page.$eval('.splice-admin-stored-finding-rule code', (node) => node.textContent),
                    'duplicate',
                  );
                  assert.equal(
                    await page.$('.splice-admin-stored-finding-identifier'),
                    null,
                    'Do not repeat the Record Information Persistent ID',
                  );
                  assert.equal(await page.$eval('.splice-admin-stored-finding-original', (node) => node.open), false);
                  assert.equal(
                    await page.$eval('[data-section="basic"] [data-property="persistentID"] a', (node) =>
                      node.getAttribute('href'),
                    ),
                    pid,
                  );
                  await page.evaluate(() => {
                    window.__findingCopies = [];
                    Object.defineProperty(navigator, 'clipboard', {
                      configurable: true,
                      value: {
                        writeText: async (value) => {
                          window.__findingCopies.push(value);
                        },
                      },
                    });
                  });
                  await page.focus('[data-section="basic"] [data-property="persistentID"] .splice-content-url-copy');
                  await page.keyboard.press('Enter');
                  assert.deepEqual(await page.evaluate(() => window.__findingCopies), [pid]);
                  assert.equal(
                    await page.$eval(
                      '[data-section="basic"] [data-property="persistentID"] .splice-content-url-status',
                      (node) => node.textContent,
                    ),
                    'Copied',
                  );
                  await page.focus('.splice-admin-stored-finding-original summary');
                  await page.keyboard.press('Enter');
                  assert.equal(await page.$eval('.splice-admin-stored-finding-original', (node) => node.open), true);
                  assert.equal(
                    await page.$eval(
                      '.splice-admin-stored-finding-original .splice-admin-finding-message',
                      (node) => node.textContent,
                    ),
                    duplicate.message,
                  );
                  await page.keyboard.press('Enter');
                } else if (name === 'warning') {
                  assert.equal(
                    await page.$eval('.splice-admin-stored-finding-heading h3', (node) => node.textContent),
                    'URL reachability',
                  );
                  assert.equal(
                    await page.$eval('.splice-admin-stored-finding-identifier a', (node) => node.getAttribute('href')),
                    pid,
                  );
                  assert.equal(
                    await page.$eval(
                      '.splice-admin-stored-finding-original .splice-admin-finding-message',
                      (node) => node.textContent,
                    ),
                    reachable.message,
                  );
                } else if (name === 'error') {
                  assert.equal(
                    await page.$eval('.splice-admin-finding-message', (node) => node.textContent),
                    required.message,
                  );
                  assert.equal((await page.$('.splice-admin-finding-error')) !== null, true);
                } else if (name === 'multiple') {
                  assert.ok(
                    (
                      await page.$$eval('.splice-admin-stored-finding-heading h3', (nodes) =>
                        nodes.map((node) => node.textContent),
                      )
                    ).includes('Duplicate record'),
                  );
                  assert.ok(
                    !(
                      await page.$$eval('.splice-admin-stored-finding-heading h3', (nodes) =>
                        nodes.map((node) => node.textContent),
                      )
                    ).includes('Existing record updated'),
                  );
                  assert.equal(
                    await page.$eval('.splice-admin-finding-unknown', (node) => node.textContent),
                    'critical',
                  );
                  assert.ok(
                    (await page.$eval('.splice-admin-stored-findings', (node) => node.textContent)).includes(
                      'Message not recorded',
                    ),
                  );
                } else if (name === 'duplicate-no-update') {
                  assert.equal(
                    await page.$eval('.splice-admin-stored-finding-heading h3', (node) => node.textContent),
                    'Duplicate record',
                  );
                  assert.equal(
                    await page.$eval('.splice-admin-finding-message', (node) => node.textContent),
                    values.duplicate.message,
                  );
                }
              }
            }
            const distinct = pid + '-different-record';
            row.constraints = {
              duplicate: { ...duplicate, message: `existing record with persistentID "${distinct}" was updated` },
            };
            await show();
            assert.equal(
              await page.$eval('.splice-admin-stored-finding-identifier a', (node) => node.getAttribute('href')),
              distinct,
            );
            assert.equal(await page.$eval('.splice-admin-stored-finding-original', (node) => node.open), false);
            assert.equal(
              await page.$eval(
                '.splice-admin-stored-finding-original .splice-admin-finding-message',
                (node) => node.textContent,
              ),
              row.constraints.duplicate.message,
            );
            row.constraints = {
              unknownRule: {
                message: 'A complete original message without a friendly explanation.',
                severity: 'warning',
              },
            };
            await show();
            assert.equal(
              await page.$eval(
                '.splice-admin-stored-findings .splice-admin-finding-message',
                (node) => node.textContent,
              ),
              row.constraints.unknownRule.message,
            );
            assert.equal(await page.$('.splice-admin-stored-finding-summary'), null);
            assert.equal(
              await page.$('.splice-admin-stored-finding-original'),
              null,
              'Plain original messages are displayed directly',
            );
            const second = 'https://example.test/second?encoded=%22original%22#part';
            row.constraints = {
              unknown_rule: {
                message: `Inspect "${pid}" and "${second}". javascript:alert(1) and https:// must remain text.`,
                severity: 'custom-' + 'x'.repeat(120),
              },
              absent: { message: null },
            };
            await show();
            const message = row.constraints.unknown_rule.message;
            assert.deepEqual(
              await page.$$eval('.splice-admin-stored-finding-description a', (nodes) =>
                nodes.map((node) => node.getAttribute('href')),
              ),
              [pid, second],
            );
            assert.equal(
              await page.$eval(
                '.splice-admin-stored-finding-original .splice-admin-finding-message',
                (node) => node.textContent,
              ),
              message,
            );
            assert.equal(
              await page.$eval('[data-css="app-content"]', (node) => node.scrollWidth > node.clientWidth),
              false,
            );
            assert.ok(
              (await page.$eval('.splice-admin-stored-findings', (node) => node.textContent)).includes(
                'Severity not recorded',
              ),
            );
            assert.deepEqual(
              await page.$$eval('.splice-admin-stored-finding-rule code', (nodes) =>
                nodes.map((node) => node.textContent),
              ),
              ['unknown_rule', 'absent'],
            );
            assert.equal(await page.$('.splice-admin-stored-findings a[href^="javascript:"]'), null);
            assert.equal(await page.$('.splice-admin-stored-findings a[href="https://"]'), null);
            assert.equal(requests.filter((request) => request.method === 'POST').length, postsBefore);
            await page.goto(base + `${listPath}/records/${uuid(1)}/show`, { waitUntil: 'networkidle0' });
            assert.equal(
              await page.$('.splice-admin-stored-findings'),
              null,
              'Validation Jobs never use the redesigned card',
            );
          } finally {
            Object.assign(row, originalRow);
            await page.setViewport({ width: 1440, height: 1100 });
          }
        },
      );
      await t.test(
        'Jobs View Findings filter remains authoritative across constraint pagination, page size and sorting',
        async () => {
          resetConstraints();
          await open('?sortBy=submitted_at&direction=asc');
          await page.click(`[data-id="${uuid(1)}"] summary`);
          await page.click(`[data-id="${uuid(1)}"] [data-testid="job-findings"]`);
          await constraintsReady();
          assert.equal(new URL(page.url()).searchParams.get('filters.job_id'), uuid(1));
          assert.ok((await page.$eval('.splice-admin-job-filter', (node) => node.textContent)).includes(uuid(1)));
          assert.match(await page.$eval('.splice-admin-list-summary', (node) => node.textContent), /57 records/);
          await mkdir('/private/tmp/splice-validation-constraints', { recursive: true });
          await page.screenshot({
            path: '/private/tmp/splice-validation-constraints/validation-constraints-filtered-1440.png',
            fullPage: true,
          });
          for (const label of ['Next ›', 'Last »', '‹ Prev', '« First']) {
            await byText('.splice-admin-list-pages button', label);
            await constraintsReady();
            assert.equal(new URL(page.url()).searchParams.get('filters.job_id'), uuid(1));
            assert.ok(
              await page.$$eval(
                'tbody [data-property-name="job_id"] a',
                (nodes, id) => nodes.every((node) => node.title === id),
                uuid(1),
              ),
            );
          }
          await page.select('select[aria-label="Rows per page"]', '10');
          await constraintsReady();
          await page.click('th[data-property-name="id"] a');
          await constraintsReady();
          assert.equal(new URL(page.url()).searchParams.get('filters.job_id'), uuid(1));
          assert.equal(new URL(page.url()).searchParams.get('perPage'), '10');
          await byText('.splice-admin-list-pages button', 'Next ›');
          await constraintsReady();
          assert.equal(await page.$eval('tbody [data-row-number]', (node) => node.textContent), '11');
          assert.ok(queries.some((query) => query.model === 'ValidationJobConstraint' && query.where?.job_id));
        },
      );
      await t.test(
        'Constraints actions use native details, associated Job Show, relative review, and native deletion/selection',
        async () => {
          resetConstraints(3);
          await openConstraints();
          await page.click('[data-id="701"] summary');
          assert.deepEqual(
            await page.$$eval('[data-id="701"] .splice-admin-row-action-links a', (nodes) =>
              nodes.map((node) => node.textContent.trim()),
            ),
            ['View Details', 'View Job', 'Review Submission', 'Delete'],
          );
          assert.equal(
            await page.$eval('[data-id="701"] [data-testid="constraint-review"]', (node) => node.getAttribute('href')),
            `/review/${uuid(1)}`,
          );
          await page.click('[data-id="701"] [data-testid="constraint-job"]');
          await page.waitForSelector('[data-testid="property-show-id"]');
          assert.ok(
            (await page.$eval('[data-testid="property-show-id"]', (node) => node.textContent)).includes(uuid(1)),
          );
          await openConstraints();
          await page.click('[data-id="701"] summary');
          await Promise.all([
            page.waitForNavigation(),
            page.click('[data-id="701"] [data-testid="constraint-review"]'),
          ]);
          assert.equal(reviews.at(-1), uuid(1));
          await openConstraints();
          await page.click('[data-id="701"] summary');
          await page.click('[data-id="701"] [data-testid="action-delete"]');
          await page.waitForSelector('dialog[open] .splice-admin-delete-confirm:not(:disabled)');
          await page.click('dialog .splice-admin-delete-confirm');
          await page.waitForFunction(() => document.querySelectorAll('tbody [data-id]').length === 2);
          await constraintsReady();
          assert.equal(findings.length, 2);
          assert.deepEqual(removed, [701]);
          await page.click('tbody input[type="checkbox"]');
          await page.waitForSelector('caption [data-testid="action-bulkDelete"]');
          await page.click('caption [data-testid="action-bulkDelete"]');
          await page.waitForSelector('dialog[open] .splice-admin-delete-confirm:not(:disabled)');
          await page.click('dialog .splice-admin-delete-confirm');
          await page.waitForFunction(() => document.querySelectorAll('tbody [data-id]').length === 1);
          assert.equal(findings.length, 1);
        },
      );
      await t.test(
        'shared Jobs and Constraints menus escape clipping, flip upward, dismiss and retain keyboard order',
        async () => {
          resetConstraints(3);
          await mkdir('/private/tmp/splice-validation-constraints', { recursive: true });
          const measurements = [];
          for (const kind of ['jobs', 'constraints'])
            for (const width of [1440, 390, 320]) {
              await page.setViewport({ width, height: 650 });
              if (kind === 'jobs') await open();
              else await openConstraints();
              measurements.push({ kind, width, ...(await checkActionMenu({ page, upward: kind === 'constraints' })) });
              await page.focus('tbody tr:last-child summary');
              await page.keyboard.press('Enter');
              await page.waitForSelector('.splice-admin-row-action-links:popover-open');
              await page.keyboard.press('Tab');
              assert.equal(
                await page.evaluate(() => document.activeElement.textContent.trim()),
                kind === 'jobs' ? 'View Job' : 'View Details',
              );
              await page.keyboard.press('Escape');
              await page.click('tbody tr:last-child summary');
              await page.waitForSelector('.splice-admin-row-action-links:popover-open');
              await page.click('h1');
              assert.equal(await page.$('.splice-admin-row-action-links:popover-open'), null);
              assert.equal(
                await page.$eval('[data-css="app-content"]', (node) => node.scrollWidth > node.clientWidth),
                false,
              );
              if ([1440, 390].includes(width)) {
                await page.setViewport({ width, height: 1100 });
                if (kind === 'constraints') {
                  await page.evaluate(() => {
                    document.querySelector('.splice-admin-list-table').scrollLeft = 0;
                    document.querySelector('[data-css="app-content"]').scrollTop = 0;
                  });
                  const contentHeight = await page.$eval('[data-css="app-content"]', (node) => node.scrollHeight);
                  await page.setViewport({ width, height: Math.max(1100, contentHeight) });
                  await page.screenshot({
                    path: `/private/tmp/splice-validation-constraints/validation-constraints-${width}.png`,
                    fullPage: true,
                  });
                }
                await page.setViewport({ width, height: 1100 });
                await page.$eval('tbody tr:last-child summary', (node) =>
                  node.scrollIntoView({ block: 'end', inline: 'end' }),
                );
                await page.click('tbody tr:last-child summary');
                await page.waitForSelector('.splice-admin-row-action-links:popover-open');
                await page.screenshot({
                  path: `/private/tmp/splice-validation-constraints/${kind}-menu-${width}.png`,
                  fullPage: true,
                });
                await page.keyboard.press('Escape');
              }
            }
          await writeFile(
            '/private/tmp/splice-validation-constraints/menu-measurements.json',
            JSON.stringify(measurements, null, 2),
          );
        },
      );
      await t.test(
        'independent slow counts and keyboard/touch-width layouts retain SPLICE shell and accessible actions',
        async () => {
          reset(4);
          // Reference-shaped retained fixtures for visual review; never use live job records.
          const examples = [
            ['DatasetCatalog', '2026-11-23T19:44:00-05:00', 49, 49, 0],
            ['SLCToolsCatalog', '2026-11-23T19:45:00-05:00', 15, 15, 0],
            ['SLCItem', '2026-11-23T19:45:10-05:00', 789, 780, 9],
            ['SLCItem', '2026-11-29T21:17:00-05:00', 789, 780, 9],
          ];
          jobs.forEach((job, index) => {
            const [catalog_type, submitted, total, saved, updated] = examples[index];
            Object.assign(job, {
              catalog_type,
              submitted_at: new Date(submitted),
              total,
              processed: total,
              saved,
              updated,
              status: 'complete',
            });
          });
          countsDelay = 150;
          try {
            await mkdir(artifacts, { recursive: true });
            for (const width of [1440, 1024, 768, 390, 320]) {
              await page.setViewport({ width, height: 1100 });
              await open();
              assert.deepEqual(await cardValues(), ['4', '4', '0']);
              assert.equal(
                await page.$eval('[data-css="app-content"]', (node) => node.scrollWidth > node.clientWidth),
                false,
              );
              assert.ok(await page.$('.splice-admin-brand'));
              await page.$eval('.splice-admin-list-table', (node) => {
                node.scrollLeft = node.scrollWidth;
              });
              await page.focus('tbody summary');
              await page.keyboard.press('Enter');
              await page.keyboard.press('Tab');
              assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'View Job');
              await page.keyboard.press('Tab');
              assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'View Findings');
              await page.keyboard.press('Tab');
              assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Review Submission');
              await page.keyboard.press('Escape');
              assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SUMMARY');
              if ([1440, 390].includes(width)) {
                await page.evaluate(() => {
                  document.activeElement.blur();
                  document.querySelector('.splice-admin-list-table').scrollLeft = 0;
                  document.querySelector('[data-css="app-content"]').scrollTop = 0;
                });
                const height = await page.$eval('[data-css="app-content"]', (node) => node.scrollHeight);
                await page.setViewport({ width, height: Math.max(1100, height) });
                await page.screenshot({ path: `${artifacts}/validation-jobs-${width}.png`, fullPage: true });
                if (width === 1440) {
                  await page.click('tbody summary');
                  await page.screenshot({ path: `${artifacts}/validation-jobs-actions-1440.png`, fullPage: true });
                }
              }
            }
          } finally {
            countsDelay = 0;
          }
          assert.deepEqual(errors, []);
        },
      );
    } finally {
      await browser?.close();
      if (server) await new Promise((done) => server.close(done));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
