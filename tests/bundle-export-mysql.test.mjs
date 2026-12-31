import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import express from 'express';
import { ReviewController } from '../src/controllers/ReviewController.ts';
import { slc_bundle_catalog } from '../src/db/entities/SLCBundleCatalog.ts';
import { slc_tools_catalog } from '../src/db/entities/SLCToolsCatalog.ts';
import { ValidationJob } from '../src/db/entities/ValidationJob.ts';
import { OntologyClasses } from '../src/db/entities/OntologyClass.ts';
import { OntologyRelations } from '../src/db/entities/OntologyRelation.ts';
import { BundleSearch, bundleExportLimit } from '../src/services/BundleSearch.ts';
import { createBundleCatalogRouter } from '../src/routes/bundleCatalog.ts';
import { bundlesMeili, bundlesMeiliEnabled } from './helpers/bundles-meili.mjs';
import { bundlesMysql, bundlesMysqlEnabled, seedBundleTestContent } from './helpers/bundles-mysql.mjs';
import { contentMetadata } from './fixtures/bundles-catalog.mjs';

const actor = { subject: 'bundle-export-fixture', roles: ['admin'] };
const fixtureId = (name) => `urn:phase8:${name}`;
const record = (name, fields = {}) => ({
  catalog_type: 'SLCBundle', persistentID: fixtureId(name), title: name,
  platform_name: 'Export fixture', url: 'https://example.invalid/bundle', natural_language: ['en'], ...fields,
});

test('canonical Bundle downloads against disposable MySQL and Meilisearch', {
  skip: !bundlesMysqlEnabled || !bundlesMeiliEnabled, timeout: 120_000,
}, async (t) => {
  const { openSchema } = await bundlesMysql(t);
  const db = await openSchema(t);
  const copy = await openSchema(t);
  for (const source of [db, copy]) {
    await source.runMigrations();
    await source.getRepository(slc_tools_catalog).insert({
      catalog_type: 'SLCToolsCatalog', platform_name: 'Export fixture', url: 'https://example.invalid/platform',
    });
    await seedBundleTestContent(source, { ...contentMetadata, persistentID: fixtureId('exercise') });
  }
  async function upload(source, records) {
    const id = new ReviewController(source, true).startJob(records, actor);
    for (let attempt = 0; attempt < 100; attempt++) {
      const job = await source.getRepository(ValidationJob).findOne({ where: { id }, relations: { constraints: true } });
      if (job && job.status !== 'processing') {
        assert.equal(job.status, 'complete');
        assert.equal(job.rejected, 0, JSON.stringify(job.constraints));
        return job;
      }
      await delay(30);
    }
    assert.fail('Bundle upload did not complete');
  }

  const book = record('Book', { type: 'book', contains: [fixtureId('Chapter Z'), fixtureId('unresolved'), fixtureId('Chapter A')] });
  const sections = [
    record('Section', { type: 'section', contains: [fixtureId('exercise'), fixtureId('missing')] }),
    record('Empty section', { type: 'section', features: [], contains: [] }),
  ];
  const input = [
    book,
    record('Chapter A', { type: 'chapter', contains: [fixtureId('Section')] }),
    record('Chapter Z', { type: 'chapter', contains: [fixtureId('Empty section'), fixtureId('Section')] }),
    ...sections,
    record('Árbol / Exact ', { author: ['Metadata Author'], keywords: [], description: '', institution: null }),
  ];
  assert.equal((await upload(db, input)).saved, input.length);

  const { service, uid } = await bundlesMeili(t);
  const search = new BundleSearch(db, uid, service);
  await search.rebuild();
  const app = express();
  app.set('views', resolve('src/views'));
  app.set('view engine', 'ejs');
  app.use(express.json(), (req, res, next) => {
    res.locals.isAdmin = req.get('x-export-fixture-role') === 'admin';
    res.locals.user = res.locals.isAdmin ? { nickname: 'Fixture' } : null;
    next();
  });
  app.use('/bundlecatalog', createBundleCatalogRouter(db, search, true));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((done) => server.close(done)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}/bundlecatalog`;
  const admin = { 'x-export-fixture-role': 'admin' };
  const repo = db.getRepository(slc_bundle_catalog);
  const idFor = async (record) => (await repo.findOneByOrFail({ persistentID: record.persistentID })).id;
  async function download(path = '/download', init) {
    const response = await fetch(origin + path, init);
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    assert.match(response.headers.get('content-disposition'), /attachment.*bundles-catalog\.json/);
    const records = await response.json();
    assert.equal(Number(response.headers.get('x-export-count')), records.length);
    return records;
  }
  const selectedRequest = (ids, authenticated = true) => ({
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(authenticated ? admin : {}) },
    body: JSON.stringify({ ids }),
  });

  await t.test('single and matching downloads preserve canonical data and round-trip through the authorized workflow', async () => {
    const records = await download();
    assert.equal(records.length, input.length);
    assert.deepEqual(await download(), records);
    const exported = new Map(records.map((row) => [row.persistentID, row]));
    assert.deepEqual((await download(`/item/${await idFor(book)}/download`)), [exported.get(book.persistentID)]);
    assert.equal((await fetch(origin + '/item/999999/download')).status, 404);
    assert.equal((await fetch(origin + '/demo/data-structures-in-practice/download')).status, 404);
    for (const original of input) {
      const actual = exported.get(original.persistentID);
      assert.ok(actual);
      for (const [key, value] of Object.entries(original)) {
        if (key === 'contains' && !value.length) assert.equal(Object.hasOwn(actual, key), false);
        else assert.deepEqual(actual[key], value);
      }
      for (const forbidden of ['id', 'revision', 'appearsIn', 'keyword_terms', 'exportRevision']) {
        assert.equal(Object.hasOwn(actual, forbidden), false);
      }
    }
    assert.equal((await upload(copy, records)).saved, records.length);
    assert.equal((await upload(copy, records)).updated, records.length);
    const { exportBundleRecords } = await import('../src/services/BundleExport.ts');
    const replay = await copy.transaction('REPEATABLE READ', async (manager) => {
      const rows = await manager.getRepository(slc_bundle_catalog).find({ order: { id: 'ASC' } });
      const output = [];
      for await (const item of exportBundleRecords(manager, rows.map(({ id }) => id))) output.push(item);
      return output;
    });
    assert.deepEqual(new Map(replay.map((row) => [row.persistentID, row])), exported);
  });

  await t.test('explicit selections remain scoped to the filter and never fall back to all rows', async () => {
    const parent = await idFor(book);
    const last = await idFor(input.at(-1));
    assert.equal((await fetch(origin + '/download', selectedRequest([parent], false))).status, 403);
    for (const selection of [[], [parent, parent], [String(parent)]]) {
      assert.equal((await fetch(origin + '/download', selectedRequest(selection))).status, 400);
    }
    assert.equal((await fetch(origin + '/download?type=type:book', selectedRequest([parent, last]))).status, 409);
    const result = await download('/download?sort=title:desc', selectedRequest([last, parent]));
    assert.deepEqual(new Set(result.map(({ persistentID }) => persistentID)), new Set([book.persistentID, input.at(-1).persistentID]));
  });

  await t.test('bounded pages return 1,253 filtered matches and the 5,000-record boundary without duplicates', async (sub) => {
    const classes = db.getRepository(OntologyClasses);
    const parent = await classes.save({ class_uri: fixtureId('parent'), label: 'Algorithm Design', is_active: true });
    const child = await classes.save({ class_uri: fixtureId('child'), label: 'Traversal', is_active: true });
    await db.getRepository(OntologyRelations).save({ parent_class: parent, child_class: child });
    const bulk = Array.from({ length: bundleExportLimit + 5 }, (_, i) => record(`bulk-${i}`, {
      title: i % 2 ? 'Workshop Z' : 'Workshop A', platform_name: 'Scale', type: i < bundleExportLimit ? 'book' : null,
      keywords: i < 1253 ? ['Traversal'] : [],
    }));
    for (let offset = 0; offset < bulk.length; offset += 500) await repo.insert(bulk.slice(offset, offset + 500));
    await search.rebuild();
    const started = performance.now();
    const criteria = '?query=Workshop&platform=Scale&keyword=Algorithm+Design&sort=title:desc';
    const result = await download('/download' + criteria);
    const ordered = [...bulk.slice(0, 1253).filter((_, i) => i % 2), ...bulk.slice(0, 1253).filter((_, i) => !(i % 2))];
    assert.deepEqual(result.map(({ persistentID }) => persistentID), ordered.map(({ persistentID }) => persistentID));
    assert.equal(new Set(result.map(({ persistentID }) => persistentID)).size, 1253);
    sub.diagnostic(`1,253-record verified export took ${Math.round(performance.now() - started)} ms`);
    const choices = await (await fetch(origin + '/matches' + criteria, { headers: admin })).json();
    assert.equal(choices.length, result.length);
    const latePage = await fetch(origin + '/' + criteria + '&itemsPerPage=25&page=51');
    assert.equal(latePage.status, 200);
    assert.match(await latePage.text(), /Showing 1251–1253 of 1253 results/);
    const crossBatch = await download('/download' + criteria, selectedRequest([choices[4].id, choices[1002].id]));
    assert.deepEqual(crossBatch, [result[4], result[1002]]);
    const boundaryStarted = performance.now();
    const boundary = await download('/download?platform=Scale&type=type:book');
    assert.deepEqual(boundary.map(({ persistentID }) => persistentID), bulk.slice(0, bundleExportLimit).map(({ persistentID }) => persistentID));
    sub.diagnostic(`5,000-record verified export took ${Math.round(performance.now() - boundaryStarted)} ms`);
    assert.equal((await fetch(origin + '/download?platform=Scale')).status, 422);
    assert.equal((await fetch(origin + '/matches?platform=Scale', { headers: admin })).status, 422);
    assert.equal((await download('/download?platform=Scale', selectedRequest([choices[0].id]))).length, 1);

    // Counts stay the same, but a stale non-hit would otherwise hide a new match.
    await repo.update({ persistentID: fixtureId('bulk-1300') }, { keywords: ['Traversal'] });
    const stale = await fetch(origin + '/download' + criteria);
    assert.equal(stale.status, 503);
    assert.equal(stale.headers.get('content-disposition'), null);
    await search.rebuild();
    assert.equal((await download('/download' + criteria)).length, 1254);
    await service.deleteIndex(uid, true);
    assert.equal((await fetch(origin + '/download' + criteria)).status, 503);
    assert.equal((await download(`/item/${await idFor(book)}/download`)).length, 1);
  });
});
