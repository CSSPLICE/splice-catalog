import { checkAdminShowScroll, scrollGeometry } from './helpers/admin-show-scroll.mjs';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import express from 'express';
import formidable from 'express-formidable';
import puppeteer from 'puppeteer';
import {
  contentPropertyGroups,
  contentPropertyValue,
  propertyHasError,
  showPropertyLabel,
} from '../src/admin-panel/components/contentProperties.js';

const integration = process.env.CONTENT_PAGES_TEST_MYSQL === 'disposable';
const artifact =
  process.env.ADMIN_CONTENT_ARTIFACT_DIR || `/private/tmp/splice-content-pages/${integration ? 'mysql' : 'fixture'}`;
const resourceId = 'slc_item_catalog';
const resourcePath = `/admin/resources/${resourceId}`;
const fields = [
  'id',
  'catalog_type',
  'persistentID',
  'platform_name',
  'iframe_url',
  'license',
  'description',
  'author',
  'institution',
  'keywords',
  'features',
  'title',
  'programming_language',
  'natural_language',
  'protocol',
  'protocol_url',
];
const arrays = [
  'author',
  'institution',
  'keywords',
  'features',
  'programming_language',
  'natural_language',
  'protocol',
  'protocol_url',
];
const sample = (id = 41) => ({
  id,
  catalog_type: 'SLCItemCatalog',
  persistentID: `https://example.test/content/${id}`,
  title: 'iSnap — Introductory Programming',
  platform_name: 'iSnap',
  iframe_url: 'https://example.test/embed/41?full=value#content',
  description:
    'An interactive tool for introductory programming.\nComplete description with every line preserved. ' +
    'Learning with snap blocks. '.repeat(12),
  license: 'https://creativecommons.org/licenses/by-nc/4.0/',
  author: ['Ada Lovelace', 'Grace Hopper'],
  institution: ['Computing Education Lab'],
  keywords: ['programming', 'binary trees'],
  features: ['Interactive exercises', 'Immediate feedback'],
  programming_language: ['JavaScript'],
  natural_language: ['English'],
  protocol: ['LTI'],
  protocol_url: ['https://example.test/protocol/lti'],
});

test('Content grouping keeps every supplied property once; nested errors and complete structured values are preserved', () => {
  const properties = [...fields, 'custom_field'].map((propertyPath) => ({ propertyPath }));
  const groups = contentPropertyGroups(properties);
  const result = groups.flatMap((group) => group.properties.map((property) => property.propertyPath));
  assert.equal(new Set(result).size, properties.length);
  assert.deepEqual([...result].sort(), [...fields, 'custom_field'].sort());
  assert.equal(groups[0].id, 'basic');
  assert.equal(propertyHasError({ propertyPath: 'keywords' }, { 'keywords.1': { message: 'problem' } }), true);
  assert.equal(propertyHasError({ propertyPath: 'keywords' }, { keywordsOther: {} }), false);
  assert.deepEqual(contentPropertyValue({ 'author.0': 'Ada', 'author.1': 'Grace' }, 'author'), ['Ada', 'Grace']);
  assert.equal(
    JSON.stringify(
      contentPropertyValue(
        { 'metadata.a.0': 'one', 'metadata.a.1': 'two', 'metadata.__proto__.literal': 'safe' },
        'metadata',
      ),
    ),
    '{"a":["one","two"],"__proto__":{"literal":"safe"}}',
  );
  assert.equal({}.literal, undefined);
  assert.equal(showPropertyLabel('Job Id / Review Url / UUID'), 'Job ID / Review URL / UUID');
  assert.equal(showPropertyLabel('Dataset Name'), 'Dataset Name');
});

test(
  `Content pages: native actions, ${integration ? 'real isolated MySQL and Meilisearch' : 'in-memory persistence and search spy'}, full forms and responsive presentation`,
  { timeout: 240000 },
  async (t) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'splice-content-pages-')));
    process.env.ADMIN_JS_TMP_DIR = directory;
    process.env.NODE_ENV = 'production';
    let browser, server, db;
    try {
      const { default: AdminJS, ApiController, Router, ValidationError } = await import('adminjs');
      const { default: AdminJSExpress, buildAssets, buildRoutes } = await import('@adminjs/express');
      const { componentsBundler, generateUserComponentEntry } = await import('adminjs/bundler');
      const { Resource } = await import('@adminjs/typeorm');
      const { AppDataSource } = await import('../src/db/data-source.ts');
      const { slc_item_catalog: model } = await import('../src/db/entities/SLCItemCatalog.ts');
      const { meilisearchService } = await import('../src/services/MeilisearchService.ts');
      const { checkRole } = await import('../src/middleware/middleware.ts');
      await AppDataSource.buildMetadatas();
      AppDataSource.initialize = AppDataSource.createQueryRunner = () =>
        assert.fail('Application database access forbidden');
      const rows = [],
        writes = [],
        indexed = [],
        requests = [];
      let nextId = 100,
        denyPost = false;
      let client;
      if (integration) {
        const port = Number(process.env.CONTENT_PAGES_TEST_MYSQL_PORT);
        assert.ok(port > 1024 && port !== 3306 && port <= 65535);
        const host = new URL(process.env.MEILISEARCH_HOST);
        assert.equal(host.hostname, '127.0.0.1');
        assert.notEqual(host.port, '7700');
        const { DataSource } = await import('typeorm');
        db = new DataSource({
          type: 'mysql',
          host: '127.0.0.1',
          port,
          username: 'root',
          password: 'content-review-only',
          database: 'content_review',
          entities: [model],
          synchronize: true,
          logging: false,
        });
        await db.initialize();
        model.useDataSource(db);
        const { MeiliSearch } = await import('meilisearch');
        client = new MeiliSearch({ host: process.env.MEILISEARCH_HOST, apiKey: process.env.MEILI_MASTER_KEY });
      } else {
        AppDataSource.getRepository = (entity) => ({ metadata: AppDataSource.getMetadata(entity) });
        const matches = (where = {}) =>
          rows.filter((row) =>
            Object.entries(where).every(([key, value]) =>
              value?.type === 'in'
                ? value.value.some((item) => String(item) === String(row[key]))
                : String(row[key]) === String(value),
            ),
          );
        model.findOneBy = async (where) => {
          const row = matches(where)[0];
          return row ? Object.assign(new model(), structuredClone(row)) : null;
        };
        model.findBy = async (where) => matches(where).map((row) => Object.assign(new model(), structuredClone(row)));
        model.find = async (options = {}) =>
          matches(options.where)
            .slice(options.skip || 0, (options.skip || 0) + (options.take || 100))
            .map((row) => Object.assign(new model(), structuredClone(row)));
        model.count = async (options = {}) => matches(options.where).length;
        model.create = (values) => Object.assign(new model(), values);
        model.prototype.save = async function () {
          if (this.catalog_type === undefined || this.persistentID === undefined) {
            const error = new Error('A required database value is missing');
            error.name = 'QueryFailedError';
            error.column = this.catalog_type === undefined ? 'catalog_type' : 'persistentID';
            throw error;
          }
          this.id ??= nextId++;
          const index = rows.findIndex((row) => row.id === this.id);
          const data = structuredClone({ ...this });
          if (index < 0) rows.push(data);
          else rows[index] = data;
          writes.push(data);
          await this.syncToMeilisearch();
          return this;
        };
        meilisearchService.indexCatalogItems = async (values) => {
          indexed.push(...values.map((value) => structuredClone({ ...value })));
          return { taskUid: indexed.length };
        };
      }
      const reset = async () => {
        if (integration) {
          await db.getRepository(model).clear();
          await db.getRepository(model).save(db.getRepository(model).create(sample()));
        } else rows.splice(0, rows.length, sample());
        writes.length = 0;
        indexed.length = 0;
      };
      await reset();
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
      const resource = admin.findResource(resourceId),
        api = new ApiController({ admin });
      await t.test(
        'native handlers, disabled native deletion, actual metadata and untouched unrelated resources',
        async () => {
          for (const action of ['show', 'edit', 'new', 'list', 'delete', 'bulkDelete'])
            assert.equal(resource.decorate().actions[action].action.handler, AdminJS.ACTIONS[action].handler);
          for (const action of ['delete', 'bulkDelete']) {
            assert.equal(resource.decorate().actions[action].isAccessible({}), false);
            assert.equal(resource.decorate().actions[action].isVisible({}), false);
          }
          const json = resource.decorate().toJSON();
          assert.deepEqual(json.showProperties.map((p) => p.propertyPath).sort(), [...fields].sort());
          assert.deepEqual(
            json.editProperties.map((p) => p.propertyPath).sort(),
            fields.filter((p) => p !== 'id').sort(),
          );
          for (const field of arrays) {
            assert.equal(json.properties[field].isArray, true);
            assert.equal(json.properties[field].type, 'string');
          }
          assert.equal(json.properties.description.type, 'textarea');
          assert.equal(
            Resource.validate,
            undefined,
            'Pre-existing native resource does not attach the class-validator engine',
          );
          assert.equal(
            json.editProperties.some((p) => p.isRequired),
            false,
            'Do not invent native required flags',
          );
          for (const id of ['OntologyClasses', 'OntologyRelations', 'OntologyAliases', 'ItemClassification'])
            assert.equal(admin.findResource(id).decorate().actions.show.action.component, undefined);
          for (const id of ['slc_tools_catalog', 'dataset_catalog'])
            for (const action of ['show', 'edit', 'new'])
              assert.equal(
                admin.findResource(id).decorate().actions[action].action.component,
                action === 'show' ? 'SpliceContentShow' : 'SpliceContentForm',
              );
          assert.equal(admin.findResource('SearchAlias').decorate().actions.show.action.component, 'SpliceAliasShow');
          const response = await api.recordAction(
            { params: { resourceId, recordId: '41', action: 'show' }, method: 'get' },
            {},
          );
          assert.equal(response.record.params['author.1'], 'Grace Hopper');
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
        requests.push({ method: req.method, path: req.path });
        if (denyPost && req.method === 'POST') {
          denyPost = false;
          return res.status(503).json({ message: 'Disposable failed response' });
        }
        next();
      });
      app.use(express.static(resolve('src/public')));
      app.use('/admin', checkRole('admin'));
      router.use(formidable());
      buildAssets({ admin, router, assets: Router.assets, routes: Router.routes });
      buildRoutes({ admin, router, routes: Router.routes });
      app.use('/admin', router);
      app.get('/fixture/url-navigation', (req, res) => res.send('Original URL destination'));
      app.use((error, req, res, next) =>
        res.status(error.statusCode || 500).json({ message: 'Disposable fixture failure' }),
      );
      server = await new Promise((done) => {
        const listener = app.listen(0, '127.0.0.1', () => done(listener));
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      await t.test('role middleware and native action permissions deny reads and writes', async () => {
        for (const role of ['anonymous', 'contributor'])
          for (const [path, method] of [
            [`${resourcePath}/records/41/show`, 'GET'],
            [`/admin/api/resources/${resourceId}/records/41/edit`, 'POST'],
            [`/admin/api/resources/${resourceId}/actions/new`, 'POST'],
          ]) {
            const result = await fetch(base + path, { method, headers: { 'x-fixture-role': role } });
            assert.equal(result.status, role === 'anonymous' ? 401 : 403);
          }
        const action = resource.decorate().actions.edit.action,
          access = action.isAccessible;
        try {
          action.isAccessible = false;
          const response = await api.recordAction(
            {
              params: { resourceId, recordId: '41', action: 'edit' },
              method: 'post',
              payload: { title: 'Unauthorized' },
            },
            {},
          );
          assert.equal(response.notice.type, 'error');
        } finally {
          action.isAccessible = access;
        }
        assert.equal((await model.findOneBy({ id: 41 })).title, sample().title);
      });
      browser = await puppeteer.launch({
        executablePath: process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        headless: true,
      });
      const page = await browser.newPage(),
        errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', (req) => (req.url().startsWith(base) ? req.continue() : req.abort()));
      await mkdir(artifact, { recursive: true });
      await page.setViewport({ width: 1440, height: 1100 });
      const open = async (path) => page.goto(base + path, { waitUntil: 'networkidle0' });
      const formReady = () => page.waitForSelector('.splice-content-record-page form input[name="title"]');
      const listReady = () => page.waitForSelector(`[data-css="${resourceId}-list-table-wrapper"][aria-busy="false"]`);
      const section = async (id, open = true) =>
        page.$eval(
          `.splice-content-form-section:nth-of-type(${{ basic: 1, description: 2, metadata: 3, technical: 4, licensing: 5 }[id]})`,
          (node, value) => {
            node.open = value;
          },
          open,
        );
      const fill = async (name, value) => {
        await page.locator(`[name="${name}"]`).fill(value);
        await page.focus('input[name="title"]');
      };
      const clickCancel = () => page.locator('.splice-admin-form-actions button::-p-text(Cancel)').click();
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
        await page.screenshot({ path: join(artifact, name), fullPage: true });
        await page.setViewport(viewport);
      };
      const save = () =>
        page.click(`[data-css="${resourceId}-edit-drawer-submit"], [data-css="${resourceId}-new-drawer-submit"]`);
      await t.test(
        'Show uses the actual title and all actual properties, full arrays/URLs/descriptions and authorized actions',
        async () => {
          await open(`${resourcePath}/records/41/show`);
          await page.waitForSelector('.splice-content-details-grid');
          assert.equal(await page.$eval('h1', (node) => node.textContent), sample().title);
          assert.equal(await page.$$eval('[data-property]', (nodes) => nodes.length), fields.length);
          assert.ok(
            (await page.$eval('[data-property="description"]', (node) => node.textContent)).includes(
              sample().description,
            ),
          );
          assert.deepEqual(
            await page.$$eval('[data-property="author"] li', (nodes) => nodes.map((node) => node.textContent)),
            sample().author,
          );
          assert.equal(await page.$eval('[data-property="iframe_url"] a', (node) => node.href), sample().iframe_url);
          assert.equal(await page.$('[data-testid="action-delete"]'), null);
          assert.ok(await page.$('[data-testid="action-edit"]'));
          await capture('show-desktop.png');
        },
      );
      await t.test(
        'Show has independent balanced stacks, consistent labels, compact original URLs, copy and mobile reading order',
        async () => {
          const original = structuredClone({ ...(await model.findOneBy({ id: 41 })) });
          const long = 'complete-original-value-'.repeat(7);
          const values = {
            persistentID: `https://example.test/content/${long}?original=one%20two&other=2#fragment`,
            iframe_url: `https://example.test/embed/${long}?literal=true#frame`,
            license: `https://example.test/licenses/${long}?attribution=retained#license`,
            protocol_url: [
              `https://example.test/protocol/first/${long}?one=1#first`,
              `https://example.test/protocol/second/${long}?two=2#second`,
            ],
          };
          const replace = async (data) =>
            integration
              ? db.getRepository(model).update({ id: 41 }, data)
              : Object.assign(
                  rows.find((row) => row.id === 41),
                  data,
                );
          try {
            await replace(values);
            await page.setViewport({ width: 1440, height: 1100 });
            await open(`${resourcePath}/records/41/show`);
            await page.waitForSelector('[data-layout="columns"]');
            assert.deepEqual(
              await page.$$eval('[data-column="left"] > article', (nodes) => nodes.map((node) => node.dataset.section)),
              ['basic', 'description', 'licensing'],
            );
            assert.deepEqual(
              await page.$$eval('[data-column="right"] > article', (nodes) =>
                nodes.map((node) => node.dataset.section),
              ),
              ['metadata', 'technical'],
            );
            const geometry = await page.$eval('.splice-content-details-grid', (grid) => {
              const box = (section) => grid.querySelector(`[data-section="${section}"]`).getBoundingClientRect();
              const left = grid.querySelector('[data-column="left"]').getBoundingClientRect();
              const right = grid.querySelector('[data-column="right"]').getBoundingClientRect();
              return {
                widths: [left.width, right.width],
                gaps: [
                  box('description').top - box('basic').bottom,
                  box('licensing').top - box('description').bottom,
                  box('technical').top - box('metadata').bottom,
                ],
                technicalTop: box('technical').top,
                descriptionTop: box('description').top,
                labels: [...grid.querySelectorAll('dt')].map((node) => node.getBoundingClientRect().width),
              };
            });
            assert.ok(Math.abs(geometry.widths[0] - geometry.widths[1]) <= 1);
            assert.ok(geometry.gaps.every((gap) => Math.abs(gap - 20) <= 1));
            assert.ok(geometry.technicalTop < geometry.descriptionTop, 'Right stack follows its own preceding card');
            assert.ok(geometry.labels.every((width) => width === 140));
            assert.equal(await page.$('[data-property="description"] dt'), null);
            assert.ok(
              await page.$$eval('.splice-content-values', (nodes) =>
                nodes.every((node) => getComputedStyle(node).paddingLeft === '0px'),
              ),
            );
            assert.equal(await page.$$eval('[data-section] h2 svg', (nodes) => nodes.length), 5);
            const expected = [values.persistentID, values.iframe_url, values.license, ...values.protocol_url];
            const actual = await page.$$eval('.splice-content-url a', (nodes) =>
              nodes.map((node) => node.getAttribute('href')),
            );
            assert.deepEqual(actual.sort(), [...expected].sort());
            assert.ok(
              await page.$$eval('.splice-content-url-row > a', (nodes) =>
                nodes.every(
                  (node) =>
                    getComputedStyle(node).whiteSpace === 'nowrap' &&
                    getComputedStyle(node).textOverflow === 'ellipsis',
                ),
              ),
            );
            await page.evaluate(() => {
              window.__copiedUrls = [];
              Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: {
                  writeText: async (value) => {
                    window.__copiedUrls.push(value);
                  },
                },
              });
            });
            for (const button of await page.$$('.splice-content-url-copy')) await button.click();
            assert.deepEqual((await page.evaluate(() => window.__copiedUrls)).sort(), [...expected].sort());
            assert.equal(await page.$('.splice-content-url-full'), null);
            assert.equal(await page.$('.splice-content-url input'), null);
            assert.ok(
              (
                await page.$eval(
                  '[data-property="persistentID"] .splice-content-url-status',
                  (node) => node.textContent,
                )
              ).includes('Copied'),
            );
            await page.evaluate(() => {
              Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: {
                  writeText: async () => {
                    throw new Error('Clipboard denied in fixture');
                  },
                },
              });
            });
            await page.click('[data-property="iframe_url"] .splice-content-url-copy');
            await page.waitForSelector('.splice-content-url-error[role="alert"]');
            assert.equal(
              await page.$$eval('[data-property]', (nodes) => new Set(nodes.map((node) => node.dataset.property)).size),
              fields.length,
            );
            await capture('show-long-urls-desktop.png');
            for (const width of [768, 390, 320]) {
              await page.setViewport({ width, height: 1000 });
              await page.waitForSelector('[data-layout="single"]');
              assert.deepEqual(
                await page.$$eval('.splice-content-details-grid > article', (nodes) =>
                  nodes.map((node) => node.dataset.section),
                ),
                ['basic', 'description', 'metadata', 'technical', 'licensing'],
              );
              assert.equal(
                await page.$eval('[data-css="app-content"]', (node) => node.scrollWidth > node.clientWidth),
                false,
              );
              if (width === 390) await capture('show-long-urls-mobile.png');
            }
          } finally {
            await replace(original);
          }
          await page.setViewport({ width: 1440, height: 1100 });
          await open(`${resourcePath}/records/41/show`);
          await page.waitForSelector('[data-layout="columns"]');
        },
      );
      await t.test(
        'Shared descriptions and compact URLs across Content, Tools, Dataset and Validation; resizing, keyboard, safe navigation and original values',
        { skip: integration },
        async () => {
          const { slc_tools_catalog: tools } = await import('../src/db/entities/SLCToolsCatalog.ts');
          const { dataset_catalog: datasets } = await import('../src/db/entities/DatasetCatalog.ts');
          const { ValidationJobConstraint: constraints } = await import(
            '../src/db/entities/ValidationJobConstraint.ts'
          );
          const { ValidationJob: jobs } = await import('../src/db/entities/ValidationJob.ts');
          const contentRow = rows.find((row) => row.id === 41),
            original = structuredClone(contentRow);
          const paragraph =
            'Learning through interactive exercises gives students room to explore, compare ideas, and build confidence. ';
          const description = paragraph.repeat(7) + '\n\n' + 'A second intentional paragraph. ' + paragraph.repeat(5);
          const destination = `${base}/fixture/url-navigation?original=${'complete-value-'.repeat(12)}#retained-fragment`;
          const tool = {
            id: 51,
            catalog_type: 'SLCToolsCatalog',
            platform_name: 'Learning Tool',
            description,
            url: destination,
            license: `https://example.test/license/${'full-value-'.repeat(20)}`,
          };
          const dataset = {
            id: 61,
            title: 'Learning Research Dataset',
            dataset_name: 'Original Dataset Name',
            description,
            resource_url: destination,
            rights: `https://example.test/rights/${'full-value-'.repeat(20)}`,
            related_publication_url: `https://example.test/publication/${'full-value-'.repeat(20)}`,
          };
          const jobId = 'fc4f23b9-8139-44d0-a765-8fdd9eb360c5';
          const finding = {
            id: 81,
            persistentID: destination,
            property: 'title',
            job_id: jobId,
            constraints: { required: { message: description, severity: 'error' } },
          };
          const job = {
            id: jobId,
            submitted_at: '2026-12-09T15:00:00Z',
            status: 'complete',
            total: 1,
            processed: 1,
            saved: 0,
            updated: 0,
          };
          const restores = [];
          for (const [entity, data] of [
            [tools, tool],
            [datasets, dataset],
            [constraints, finding],
            [jobs, job],
          ]) {
            for (const method of ['findOneBy', 'findBy']) {
              const previous = entity[method];
              restores.push(() => {
                entity[method] = previous;
              });
              entity[method] = async () =>
                method === 'findBy' ? [Object.assign(new entity(), data)] : Object.assign(new entity(), data);
            }
          }
          const beforeWrites = writes.length;
          // Capture this interaction fixture without changing viewport geometry or remounting responsive cards.
          const capture = (name) => page.screenshot({ path: join(artifact, name), fullPage: true });
          const textSelector = '.splice-content-description-text',
            toggle = '.splice-content-description-toggle';
          const measure = () =>
            page.$eval(textSelector, (n) => ({
              height: n.clientHeight,
              full: n.scrollHeight,
              line: parseFloat(getComputedStyle(n).lineHeight),
              text: n.textContent,
              whitespace: getComputedStyle(n).whiteSpace,
            }));
          try {
            Object.assign(contentRow, { description, iframe_url: destination });
            for (const [id, recordId, data] of [
              [resourceId, 41, contentRow],
              ['slc_tools_catalog', 51, tool],
              ['dataset_catalog', 61, dataset],
            ]) {
              const show = `/admin/resources/${id}/records/${recordId}/show`;
              for (const width of [1440, 390]) {
                await page.setViewport({ width, height: 1100 });
                await open(show);
                await page.waitForSelector(`${toggle}[aria-expanded="false"]`);
                if (id === 'dataset_catalog') {
                  // Restore the previous positioning in this isolated fixture to demonstrate the actual cause.
                  const legacy = await page.addStyleTag({
                    content: '.splice-content-url { position: static !important; }',
                  });
                  const broken = await page.evaluate(scrollGeometry);
                  assert.ok(
                    broken.documentHeight > broken.viewport + 1,
                    'Uncontained live feedback reproduces document overflow',
                  );
                  assert.ok(
                    broken.status.some((status) => !status.positionedLocally && status.bottom > broken.viewport),
                  );
                  await page.evaluate(() => {
                    document.querySelector('[data-css="app-content"]').scrollTop = 1e7;
                    window.scrollTo(0, 1e7);
                  });
                  await page.screenshot({ path: join(artifact, `dataset-before-${width}.png`), fullPage: true });
                  await legacy.evaluate((node) => node.remove());
                  await page.waitForFunction(() => document.scrollingElement.scrollHeight <= innerHeight + 1);
                  const fixed = await checkAdminShowScroll(page);
                  await writeFile(
                    join(artifact, `dataset-scroll-${width}.json`),
                    JSON.stringify({ broken, fixed }, null, 2),
                  );
                  await page.evaluate(() => {
                    document.querySelector('[data-css="app-content"]').scrollTop = 1e7;
                  });
                  await page.screenshot({ path: join(artifact, `dataset-after-bottom-${width}.png`), fullPage: true });
                  await page.evaluate(() => {
                    document.querySelector('[data-css="app-content"]').scrollTop = 0;
                  });
                } else await checkAdminShowScroll(page);
                const collapsed = await measure();
                const collapsedScrollHeight = await page.$eval('[data-css="app-content"]', (node) => node.scrollHeight);
                assert.ok(collapsed.height <= collapsed.line * 4 + 1);
                assert.ok(collapsed.full > collapsed.height);
                assert.equal(collapsed.text, description, 'Original paragraphs are intact in the rendered text');
                assert.equal(collapsed.whitespace, 'pre-line');
                assert.equal(await page.$('.splice-content-url-full'), null);
                assert.ok(
                  await page.$$eval('.splice-content-url-row > a', (nodes) =>
                    nodes.every(
                      (n) =>
                        getComputedStyle(n).whiteSpace === 'nowrap' &&
                        getComputedStyle(n).textOverflow === 'ellipsis' &&
                        n.title === n.getAttribute('href'),
                    ),
                  ),
                );
                assert.ok(
                  await page.$$eval('.splice-content-url-row > a', (nodes) =>
                    nodes.some((n) => n.clientWidth < n.scrollWidth),
                  ),
                );
                assert.equal(await page.$eval('[data-css="app-content"]', (n) => n.scrollWidth > n.clientWidth), false);
                assert.equal(await page.$eval(toggle, (n) => n.textContent.trim()), 'See more');
                assert.equal(
                  await page.$eval(toggle, (n) => n.getAttribute('aria-controls')),
                  await page.$eval(textSelector, (n) => n.id),
                );
                if (id === 'dataset_catalog') {
                  assert.equal(await page.$eval('[data-property="title"] dt', (n) => n.textContent), 'Title');
                  assert.equal(
                    await page.$eval('[data-property="dataset_name"] dt', (n) => n.textContent),
                    'Dataset Name',
                  );
                  assert.equal(await page.$eval('[data-property="title"] dd', (n) => n.textContent), dataset.title);
                  assert.equal(
                    await page.$eval('[data-property="dataset_name"] dd', (n) => n.textContent),
                    dataset.dataset_name,
                  );
                }
                await capture(`${id}-refined-${width === 1440 ? 'desktop' : 'mobile'}-collapsed.png`);
                await page.focus(toggle);
                await page.keyboard.press('Enter');
                await page.waitForSelector(`${toggle}[aria-expanded="true"]`);
                assert.equal(await page.$eval(toggle, (n) => n.textContent.trim()), 'See less');
                const expanded = await measure();
                await checkAdminShowScroll(page);
                assert.ok(expanded.height > collapsed.height);
                assert.ok(Math.abs(expanded.full - expanded.height) <= 1);
                await capture(`${id}-refined-${width === 1440 ? 'desktop' : 'mobile'}-expanded.png`);
                await page.focus(toggle);
                await page.keyboard.press('Space');
                await page.waitForSelector(`${toggle}[aria-expanded="false"]`);
                await checkAdminShowScroll(page);
                assert.ok(
                  Math.abs(
                    (await page.$eval('[data-css="app-content"]', (node) => node.scrollHeight)) - collapsedScrollHeight,
                  ) <= 1,
                  'Collapse restores the natural content height',
                );
                for (const short of ['A short description.', 'One\nTwo\nThree\nFour', '']) {
                  data.description = short;
                  await open(show);
                  await page.waitForSelector(textSelector);
                  assert.equal(await page.$(toggle), null, `No control for ${JSON.stringify(short)}`);
                  assert.ok((await measure()).height <= (await measure()).line * 4 + 1);
                }
                data.description = description;
              }
              // Detect new overflow when a short, naturally wrapped paragraph becomes narrow.
              data.description = 'Natural wrapping follows the available card width. '.repeat(5);
              await page.setViewport({ width: 1000, height: 1100 });
              await open(show);
              await page.waitForSelector(textSelector);
              assert.equal(await page.$(toggle), null);
              await page.setViewport({ width: 390, height: 1100 });
              await page.waitForSelector(toggle);
              await page.click(toggle);
              await page.setViewport({ width: 1000, height: 1100 });
              await page.waitForFunction(() => !document.querySelector('.splice-content-description-toggle'));
              data.description = description;
            }
            await page.setViewport({ width: 1440, height: 1100 });
            await open('/admin/resources/ValidationJobConstraint/records/81/show');
            await page.waitForSelector('.splice-admin-finding-message');
            assert.equal(await page.$eval('.splice-admin-finding-message', (n) => n.textContent), description);
            assert.equal(await page.$('.splice-admin-finding-preview'), null);
            assert.equal(await page.$(toggle), null, 'Findings never acquire description truncation');
            assert.equal(await page.$('.splice-content-url-full'), null);
            assert.equal(await page.$eval('.splice-content-url a', (n) => n.getAttribute('href')), destination);
            assert.equal(await page.$eval('.splice-content-url a', (n) => getComputedStyle(n).whiteSpace), 'nowrap');
            await capture('Validation-refined-desktop.png');
            await page.setViewport({ width: 390, height: 1100 });
            await capture('Validation-refined-mobile.png');
            await open(`${resourcePath}/records/41/show`);
            await page.evaluate(() => {
              window.__originalCopies = [];
              Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: {
                  writeText: async (value) => {
                    window.__originalCopies.push(value);
                  },
                },
              });
            });
            await page.click('[data-property="iframe_url"] .splice-content-url-copy');
            assert.deepEqual(await page.evaluate(() => window.__originalCopies), [destination]);
            const popupReady = browser.waitForTarget(
              (target) => target.type() === 'page' && target.url() === destination,
            );
            await page.click('[data-property="iframe_url"] .splice-content-url a');
            const popup = await (await popupReady).page();
            await popup.waitForFunction(() => document.body.textContent.includes('Original URL destination'));
            assert.equal(popup.url(), destination);
            assert.equal(await popup.evaluate(() => window.opener), null);
            await popup.close();
            for (const unsafe of ['javascript:alert(1)', 'data:text/html,unsafe', 'https://']) {
              contentRow.iframe_url = unsafe;
              await open(`${resourcePath}/records/41/show`);
              assert.equal(await page.$('[data-property="iframe_url"] a'), null);
              assert.equal(await page.$eval('[data-property="iframe_url"] dd', (n) => n.textContent), unsafe);
            }
            const stubClipboard = () =>
              page.evaluate(() => {
                window.__copiedIdentifiers = [];
                Object.defineProperty(navigator, 'clipboard', {
                  configurable: true,
                  value: {
                    writeText: async (value) => {
                      window.__copiedIdentifiers.push(value);
                    },
                  },
                });
              });
            const expectCopy = async (path, expected) => {
              const button = `[data-property="${path}"] .splice-content-url-copy`;
              await page.focus(button);
              await page.keyboard.press('Enter');
              await page.waitForFunction(
                (selector) => document.querySelector(selector)?.title === 'Copied',
                {},
                button,
              );
              assert.equal((await page.evaluate(() => window.__copiedIdentifiers)).at(-1), expected);
              assert.equal(
                await page.$eval(`[data-property="${path}"] .splice-content-url-status`, (node) => node.textContent),
                'Copied',
              );
            };
            for (const width of [1440, 390]) {
              await page.setViewport({ width, height: 1100 });
              await open(`/admin/resources/ValidationJob/records/${jobId}/show`);
              await page.waitForSelector('[data-property="id"] .splice-content-url-copy');
              await stubClipboard();
              await checkAdminShowScroll(page);
              assert.equal(await page.$eval('[data-property="id"] dt', (node) => node.textContent), 'ID');
              assert.equal(await page.$eval('[data-property="url"] dt', (node) => node.textContent), 'URL');
              const reviewPath = `/review/${jobId}`;
              assert.equal(
                await page.$eval('[data-property="url"] a', (node) => node.getAttribute('href')),
                reviewPath,
              );
              assert.equal(await page.$eval('[data-property="url"] a', (node) => node.target), '');
              await expectCopy('id', jobId);
              await expectCopy('url', new URL(reviewPath, base).href);
              assert.equal(await page.$('[data-property="total"] .splice-content-url-copy'), null);
              assert.equal(await page.$('[data-property="status"] .splice-content-url-copy'), null);
              assert.equal(await page.$('.splice-content-url-full'), null);
              assert.equal(
                await page.$eval('[data-css="app-content"]', (node) => node.scrollWidth > node.clientWidth),
                false,
              );
              await capture(`ValidationJob-copy-${width === 1440 ? 'desktop' : 'mobile'}.png`);
              await open('/admin/resources/ValidationJobConstraint/records/81/show');
              await stubClipboard();
              await expectCopy('job_id', jobId);
              await checkAdminShowScroll(page);
              assert.equal(
                await page.$eval('[data-property="job_id"] a', (node) => node.getAttribute('href')),
                `/admin/resources/ValidationJob/records/${jobId}/show`,
              );
              assert.equal(await page.$('[data-property="id"] .splice-content-url-copy'), null);
              assert.equal(await page.$('[data-property="property"] .splice-content-url-copy'), null);
              await capture(`ValidationConstraint-copy-${width === 1440 ? 'desktop' : 'mobile'}.png`);
              await page.click('[data-property="job_id"] a');
              await page.waitForFunction(
                (expected) => location.pathname === expected,
                {},
                `/admin/resources/ValidationJob/records/${jobId}/show`,
              );
              await page.waitForSelector('[data-property="id"] .splice-content-url-copy');
            }
            for (const [id, recordId] of [
              [resourceId, 41],
              ['slc_tools_catalog', 51],
              ['dataset_catalog', 61],
            ]) {
              for (const width of [1440, 390]) {
                await page.setViewport({ width, height: 900 });
                for (const action of ['edit', 'new']) {
                  const path =
                    action === 'new'
                      ? `/admin/resources/${id}/actions/new`
                      : `/admin/resources/${id}/records/${recordId}/edit`;
                  await open(path);
                  await page.waitForSelector('form.splice-admin-form-card');
                  await page.$$eval('form.splice-admin-form-card details', (nodes) =>
                    nodes.forEach((node) => {
                      node.open = true;
                    }),
                  );
                  const geometry = await checkAdminShowScroll(page);
                  await writeFile(
                    join(artifact, `${id}-${action}-scroll-${width}.json`),
                    JSON.stringify(geometry, null, 2),
                  );
                }
              }
            }
            const rawIdentifier = 'urn:splice:original-record:' + 'complete-identifier-'.repeat(15);
            contentRow.persistentID = rawIdentifier;
            await open(`${resourcePath}/records/41/show`);
            await stubClipboard();
            await expectCopy('persistentID', rawIdentifier);
            assert.equal(await page.$('[data-property="persistentID"] a'), null);
            assert.equal(await page.$('[data-property="id"] .splice-content-url-copy'), null);
            finding.persistentID = rawIdentifier;
            await open('/admin/resources/ValidationJobConstraint/records/81/show');
            await stubClipboard();
            await expectCopy('persistentID', rawIdentifier);
            assert.equal(await page.$('[data-property="persistentID"] a'), null);
            dataset.name_identifier = 'doi:10.1234/' + 'complete-research-identifier-'.repeat(12);
            await open('/admin/resources/dataset_catalog/records/61/show');
            await stubClipboard();
            await expectCopy('name_identifier', dataset.name_identifier);
            assert.equal(await page.$('[data-property="title"] .splice-content-url-copy'), null);
            assert.equal(await page.$('[data-property="dataset_name"] .splice-content-url-copy'), null);
            assert.equal(
              await page.$eval('[data-property="resource_url_type"] dt', (node) => node.textContent),
              'Resource URL Type',
            );
            // Clipboard failure leaves the ID and its navigation intact, with the same shared feedback.
            await page.evaluate(() =>
              Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: {
                  writeText: async () => {
                    throw new Error('Fixture clipboard denied');
                  },
                },
              }),
            );
            await page.click('[data-property="name_identifier"] .splice-content-url-copy');
            await page.waitForSelector('[data-property="name_identifier"] .splice-content-url-error');
            assert.equal(
              await page.$eval(
                '[data-property="name_identifier"] .splice-content-copy-value',
                (node) => node.textContent,
              ),
              dataset.name_identifier,
            );
            assert.equal(writes.length, beforeWrites, 'Display interactions perform no mutations');
          } finally {
            Object.assign(contentRow, original);
            restores.reverse().forEach((restore) => restore());
            await page.setViewport({ width: 1440, height: 1100 });
            await open(`${resourcePath}/records/41/show`);
            await page.waitForSelector('[data-property="title"]');
          }
        },
      );
      await t.test(
        'Edit contains every native editable field; closed sections retain mounted native inputs and typed values',
        async () => {
          await page.click('[data-testid="action-edit"]');
          await formReady();
          assert.equal(await page.$('input[name="id"]'), null);
          assert.equal(await page.$eval('form details', (node) => node.open), true);
          assert.equal(await page.$$eval('form details:not([open])', (nodes) => nodes.length), 4);
          for (const name of fields.filter((name) => name !== 'id'))
            assert.ok(await page.$(`[data-testid="property-edit-${name}"]`), name);
          await capture('edit-desktop.png');
          await section('description');
          await fill('description', 'Unsaved multiline description\nKept through collapse');
          await page.click('details:nth-of-type(2) summary');
          await section('description');
          assert.equal(
            await page.$eval('textarea[name="description"]', (node) => node.value),
            'Unsaved multiline description\nKept through collapse',
          );
          await section('metadata');
          await fill('keywords.0', 'Retained structured item');
          await section('metadata', false);
          await section('metadata');
          assert.equal(await page.$eval('input[name="keywords.0"]', (node) => node.value), 'Retained structured item');
          await clickCancel();
          await listReady();
          assert.equal((await model.findOneBy({ id: 41 })).description, sample().description);
        },
      );
      await t.test(
        'Native Create and Edit persist exact strings and structured arrays once and retain query/navigation',
        async () => {
          await open(`${resourcePath}/actions/new?catalog_type=SLCItemCatalog&perPage=10&sortBy=id&direction=desc`);
          await formReady();
          assert.equal(await page.$eval('input[name="catalog_type"]', (node) => node.value), 'SLCItemCatalog');
          await capture('create-desktop.png');
          await fill('title', 'Disposable created content');
          await fill('persistentID', 'https://example.test/content/disposable-created');
          await fill('platform_name', 'Disposable platform');
          await section('description');
          await fill('description', 'Created multiline description\nSecond line');
          await section('metadata');
          await page.click('[data-testid="keywords-add"]');
          await fill('keywords.0', 'Literal structured value');
          await section('licensing');
          await page.click('[data-testid="author-add"]');
          await fill('author.0', 'Disposable author');
          await section('technical');
          await fill('iframe_url', 'https://example.test/created?literal=true');
          const before = requests.filter((req) => req.method === 'POST').length;
          await page.$eval('.splice-admin-form-card', (form) => {
            form.requestSubmit();
            form.requestSubmit();
          });
          await listReady();
          assert.equal(requests.filter((req) => req.method === 'POST').length - before, 1);
          const created = (await model.find()).find((row) => row.title === 'Disposable created content');
          assert.ok(created);
          assert.deepEqual(created.keywords, ['Literal structured value']);
          assert.deepEqual(created.author, ['Disposable author']);
          assert.equal(created.description, 'Created multiline description\r\nSecond line');
          assert.equal(new URL(page.url()).searchParams.get('perPage'), '10');
          await open(`${resourcePath}/records/${created.id}/edit?perPage=10&sortBy=id&direction=desc`);
          await formReady();
          await fill('title', 'Disposable edited content');
          await section('metadata');
          await fill('keywords.0', 'Edited structured value');
          await page.click('[data-testid="keywords-add"]');
          await fill('keywords.1', 'Second value');
          await section('licensing');
          await page.click('[data-testid="property-edit-author"] [data-testid="delete-item"]');
          await save();
          await listReady();
          const edited = await model.findOneBy({ id: created.id });
          assert.deepEqual(edited.keywords, ['Edited structured value', 'Second value']);
          assert.deepEqual(edited.author, []);
          assert.equal(edited.title, 'Disposable edited content');
          assert.equal(new URL(page.url()).searchParams.get('sortBy'), 'id');
          if (integration) {
            await db.destroy();
            await db.initialize();
            model.useDataSource(db);
            assert.deepEqual(
              (await model.findOneBy({ id: created.id })).keywords,
              edited.keywords,
              'Data survives actual MySQL reconnect',
            );
            let document;
            for (let attempt = 0; attempt < 60; attempt++) {
              try {
                document = await client.index('catalog').getDocument(created.id);
                if (document.title === edited.title) break;
              } catch {}
              await new Promise((done) => setTimeout(done, 100));
            }
            assert.equal(document.title, edited.title);
            assert.deepEqual(document.keywords, edited.keywords);
            await writeFile(
              join(artifact, 'integration-evidence.json'),
              JSON.stringify({ mysqlReconnected: true, id: created.id, stored: edited, indexed: document }, null, 2),
            );
          } else {
            assert.ok(indexed.some((row) => row.title === edited.title));
          }
        },
      );
      await t.test('Pending edits block duplicate submissions and Cancel while preserving native save', async () => {
        const originalUpdate = resource.update;
        let release;
        resource.update = async (...args) => {
          await new Promise((done) => {
            release = done;
          });
          return originalUpdate.apply(resource, args);
        };
        try {
          await open(`${resourcePath}/records/41/edit`);
          await formReady();
          await fill('title', 'iSnap — Introductory Programming');
          const before = requests.filter((req) => req.method === 'POST').length;
          await page.$eval('form.splice-admin-form-card', (form) => {
            form.requestSubmit();
            form.requestSubmit();
          });
          await page.waitForSelector('form[aria-busy="true"]');
          assert.equal(
            await page.$eval('.splice-admin-form-actions button[type="button"]', (node) => node.disabled),
            true,
          );
          while (!release) await new Promise((done) => setTimeout(done, 10));
          release();
          await listReady();
          assert.equal(requests.filter((req) => req.method === 'POST').length - before, 1);
        } finally {
          release?.();
          resource.update = originalUpdate;
        }
      });
      await t.test(
        'Existing required-field behavior is documented without attaching a new validation engine',
        async () => {
          const response = await api.resourceAction(
            {
              params: { resourceId, action: 'new' },
              method: 'post',
              payload: { persistentID: 'https://example.test/missing-required' },
            },
            {},
          );
          assert.equal(response.notice.type, 'error');
          assert.ok(Object.keys(response.record.errors).length > 0);
          const noTitle = await api.resourceAction(
            {
              params: { resourceId, action: 'new' },
              method: 'post',
              payload: {
                catalog_type: 'SLCItemCatalog',
                persistentID: 'https://example.test/preexisting-blank-title',
                title: '',
              },
            },
            {},
          );
          assert.equal(
            noTitle.notice.type,
            'success',
            'Pre-existing native AdminJS does not enforce entity IsNotEmpty title annotation',
          );
        },
      );
      if (integration)
        await t.test(
          'Pre-existing primary-key editing and comma-delimited array limitations stay unchanged',
          async () => {
            const response = await api.recordAction(
              {
                params: { resourceId, recordId: '41', action: 'edit' },
                method: 'post',
                payload: { persistentID: 'https://example.test/changed-primary-key' },
              },
              {},
            );
            assert.equal(response.notice.type, 'error');
            assert.equal((await model.findOneBy({ id: 41 })).persistentID, sample().persistentID);
            const entry = await db.getRepository(model).save(
              db.getRepository(model).create({
                catalog_type: 'SLCItemCatalog',
                persistentID: 'https://example.test/comma-diagnostic',
                title: 'Disposable comma diagnostic',
                keywords: ['one,two'],
              }),
            );
            assert.deepEqual((await model.findOneBy({ id: entry.id })).keywords, ['one', 'two']);
            await writeFile(
              join(artifact, 'preexisting-issues.json'),
              JSON.stringify(
                {
                  nativeRequiredFlags: false,
                  classValidatorAttached: false,
                  blankTitleAccepted: true,
                  primaryKeyEditError: response.record.errors,
                  commaListRead: (await model.findOneBy({ id: entry.id })).keywords,
                  syncFailurePolicy: 'Entity hook logs errors and allows database persistence to succeed; unchanged.',
                },
                null,
                2,
              ),
            );
          },
        );
      await t.test(
        'Native field validation responses open the relevant section and preserve unsaved structured values',
        async () => {
          const originalUpdate = resource.update;
          resource.update = async () => {
            throw new ValidationError({
              'keywords.0': { type: 'fixtureValidation', message: 'Disposable native field error' },
            });
          };
          try {
            await open(`${resourcePath}/records/41/edit`);
            await formReady();
            await fill('title', 'Retained after validation');
            await save();
            await page.waitForFunction(() => document.querySelector('details:nth-of-type(3)').open);
            assert.equal(await page.$eval('input[name="title"]', (node) => node.value), 'Retained after validation');
            assert.equal(await page.$eval('input[name="keywords.0"]', (node) => node.value), sample().keywords[0]);
            await capture('validation-expanded.png');
          } finally {
            resource.update = originalUpdate;
          }
          await clickCancel();
          await listReady();
        },
      );
      await t.test(
        'Native required flags are respected, including fields inside closed sections (synthetic presentation signal)',
        async () => {
          const property = resource.decorate().properties.license,
            old = property.options.isRequired;
          property.options.isRequired = true;
          try {
            await open(`${resourcePath}/actions/new`);
            await formReady();
            await fill('title', 'Native required flag fixture');
            const before = requests.filter((req) => req.method === 'POST').length;
            await save();
            await page.waitForFunction(() => document.querySelector('details:nth-of-type(5)').open);
            assert.equal(await page.$eval('input[name="license"]', (node) => node.required), true);
            assert.equal(requests.filter((req) => req.method === 'POST').length, before);
          } finally {
            property.options.isRequired = old;
          }
          await clickCancel();
          await listReady();
        },
      );
      await t.test(
        'Failed submissions retain entered values and disable uncertain re-submission without retry',
        async () => {
          await open(`${resourcePath}/records/41/edit`);
          await formReady();
          await fill('title', 'Retained after failure');
          await section('metadata');
          await fill('keywords.0', 'Retained array after failure');
          denyPost = true;
          const before = requests.filter((req) => req.method === 'POST').length;
          await save();
          await page.waitForSelector('.splice-admin-resource-state[role="alert"]');
          assert.equal(await page.$eval('input[name="title"]', (node) => node.value), 'Retained after failure');
          assert.equal(
            await page.$eval('input[name="keywords.0"]', (node) => node.value),
            'Retained array after failure',
          );
          assert.equal(
            await page.$eval('.splice-admin-form-actions button[type="submit"]', (node) => node.disabled),
            true,
          );
          assert.equal(requests.filter((req) => req.method === 'POST').length - before, 1);
          await capture('save-error.png');
          await clickCancel();
          await listReady();
        },
      );
      await t.test(
        'Desktop and mobile Show/Edit/Create layouts, keyboard sections and full native field access',
        async () => {
          for (const width of [1440, 768, 390, 320]) {
            await page.setViewport({ width, height: 1000 });
            for (const [name, path] of [
              ['show', `${resourcePath}/records/41/show`],
              ['edit', `${resourcePath}/records/41/edit`],
              ['create', `${resourcePath}/actions/new`],
            ]) {
              await open(path);
              await page.waitForSelector(name === 'show' ? '.splice-content-details-grid' : 'form input[name="title"]');
              assert.equal(
                await page.$eval('[data-css="app-content"]', (node) => node.scrollWidth > node.clientWidth),
                false,
                `${name} ${width}`,
              );
              if (width === 1440 || width === 390)
                await capture(`${name}-${width === 1440 ? 'desktop' : 'mobile'}.png`);
              if (name !== 'show') {
                await page.focus('details:nth-of-type(2) summary');
                await page.keyboard.press('Enter');
                assert.equal(await page.$eval('details:nth-of-type(2)', (node) => node.open), true);
                await page.keyboard.press('Tab');
                assert.equal(await page.evaluate(() => document.activeElement.name), 'description');
                await section('licensing');
                await section('metadata');
                await section('technical');
                assert.equal(
                  await page.$eval('[data-css="app-content"]', (node) => node.scrollWidth > node.clientWidth),
                  false,
                  `${name} expanded ${width}`,
                );
                if (width === 390) await capture(`${name}-mobile-expanded.png`);
              }
            }
          }
          assert.deepEqual(errors, []);
          assert.ok(
            requests
              .filter((req) => req.method === 'POST')
              .every((req) => req.path.startsWith(`/admin/api/resources/${resourceId}/`)),
          );
        },
      );
    } finally {
      await browser?.close();
      server?.closeAllConnections();
      if (server) await new Promise((done) => server.close(done));
      if (db?.isInitialized) await db.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
