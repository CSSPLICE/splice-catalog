import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { BundleSearch, bundleFacetFields } from '../src/services/BundleSearch.ts';
import { BundleService } from '../src/services/BundleService.ts';
import { BundleRelationshipService } from '../src/services/BundleRelationshipService.ts';
import { OntologyClasses } from '../src/db/entities/OntologyClass.ts';
import { OntologyAliases } from '../src/db/entities/OntologyAlias.ts';
import { OntologyRelations } from '../src/db/entities/OntologyRelation.ts';
import { SearchAlias } from '../src/db/entities/SearchAlias.ts';
import { slc_bundle_catalog } from '../src/db/entities/SLCBundleCatalog.ts';
import { slc_tools_catalog } from '../src/db/entities/SLCToolsCatalog.ts';
import { importLocalBundles } from '../src/scripts/importLocalBundles.ts';
import { bundlesMysql, bundlesMysqlEnabled } from './helpers/bundles-mysql.mjs';
import { bundlesMeili, bundlesMeiliEnabled } from './helpers/bundles-meili.mjs';

const enabled = bundlesMysqlEnabled && bundlesMeiliEnabled;
const actor = { subject: 'bundle-search-fixture', roles: ['admin'] };
const blank = Object.fromEntries(['query', 'type', ...Object.keys(bundleFacetFields)].map((field) => [field, '']));

test('Bundle search against disposable MySQL and Meilisearch', { skip: !enabled, timeout: 120_000 }, async (t) => {
  const { openSchema } = await bundlesMysql(t);
  const db = await openSchema(t);
  await db.runMigrations();
  const { service, uid } = await bundlesMeili(t);
  const search = new BundleSearch(db, uid, service);
  const bundles = new BundleService(db, undefined, search);
  const index = service.indexFor(uid);
  const repo = db.getRepository(slc_bundle_catalog);
  const matchingIds = (sort) => db.transaction('REPEATABLE READ', (manager) => search.matchingIds(manager, blank, sort));
  await db.getRepository(slc_tools_catalog).insert({
    catalog_type: 'SLCToolsCatalog',
    platform_name: 'OpenDSA',
    url: 'https://example.test/opendsa',
    description: 'Fixture provider platform',
  });
  const options = {
    title: 'Dijkstra traversal',
    description: 'Weighted path lesson',
    platform_name: 'Training "Lab"',
    url: 'https://example.test/graph',
    keywords: ['Graph_Traversal'],
    type: 'section',
    author: ['Grace Hopper'],
    natural_language: ['en'],
    programming_language: ['Python'],
  };
  async function ids(filters = {}, sort = '', page = 1, size = 25) {
    return (await search.page({ ...blank, ...filters }, sort, page, size)).hits.map(({ id }) => id);
  }

  await t.test('rebuild indexes the 11 provider records once and excludes the demonstration', async () => {
    const source = await readFile('data/OpenDSABooks.json', 'utf8');
    const provider = JSON.parse(source);
    assert.equal(provider.length, 11);
    const report = await importLocalBundles(db, source, true);
    assert.equal(report.committed, provider.length, JSON.stringify(report.records.flatMap(({ findings }) =>
      findings.filter(({ severity }) => severity === 'error'))));
    await search.rebuild();
    await search.rebuild();
    const { hits, totalHits, totalPages } = await search.page(blank, '', 1, 10);
    assert.equal(totalHits, 11);
    assert.equal(totalPages, 2);
    assert.equal(hits.length, 10);
    const rows = await search.rows((await matchingIds('')).map((id) => ({ id })));
    assert.deepEqual(
      rows.map(({ persistentID }) => persistentID),
      provider.map(({ persistentID }) => persistentID),
    );
    assert.equal(await index.getStats().then(({ numberOfDocuments }) => numberOfDocuments), 11);
    assert.deepEqual(await ids({ query: 'Data Structures in Practice Prototype' }), []);
  });

  let id;
  await t.test('searches indexed metadata, applies exact filters, pages and sorts', async () => {
    const saved = await bundles.upsert(actor, options.url, options, null);
    id = saved.bundle.id;
    assert.equal(saved.searchSynced, true);
    for (const query of ['Dijkstra', 'weighted path', 'graph traversal', 'Grace Hopper']) {
      assert.deepEqual(await ids({ query, platform: options.platform_name }), [id]);
    }
    assert.deepEqual(
      await ids({
        author: 'Grace Hopper',
        natural_language: 'en',
        programming_language: 'Python',
        type: 'type:section',
      }),
      [id],
    );
    assert.deepEqual(await ids({ type: 'unset', platform: options.platform_name }), []);
    const ordered = await matchingIds('title:desc');
    const page = await ids({}, 'title:desc', 2, 4);
    assert.deepEqual(page, ordered.slice(4, 8));
    assert.deepEqual((await index.getDocument(id)).features, []);
  });

  await t.test('uses database search aliases and ontology terms without modifying stored keywords', async () => {
    const classes = db.getRepository(OntologyClasses);
    const parent = await classes.save({ class_uri: 'urn:phase6:graph-theory', label: 'Graph Theory', is_active: true });
    const child = await classes.save({
      class_uri: 'urn:phase6:graph-traversal',
      label: 'Graph_Traversal',
      is_active: true,
    });
    await db.getRepository(OntologyRelations).save({ parent_class: parent, child_class: child });
    await db.getRepository(OntologyAliases).save({ alias: 'Walk the graph', class: child, is_active: true });
    await db.getRepository(SearchAlias).save({ term: 'Pseudonym', synonym: 'Dijkstra', is_active: 1 });
    await db.getRepository(SearchAlias).save({ term: 'Inactive marker', synonym: 'Dijkstra', is_active: 0 });
    await search.configure();
    assert.deepEqual(await ids({ query: 'Pseudonym' }), [id]);
    assert.deepEqual(await ids({ query: 'Inactive marker' }), []);
    assert.deepEqual(await ids({ query: 'Walk the graph' }), [id]);
    assert.deepEqual(await ids({ keyword: 'Graph Theory' }), [id]);
    assert.deepEqual(await ids({ keyword: 'Walk the graph' }), [id]);
    assert.deepEqual((await repo.findOneByOrFail({ id })).keywords, ['Graph_Traversal']);
  });

  await t.test(
    'rollback never indexes and retries read committed state after indexing failures and deletion',
    async (sub) => {
      const relationships = new BundleRelationshipService(db);
      sub.mock.method(relationships, 'revalidate', async () => {
        throw new Error('Fixture rollback');
      });
      await assert.rejects(
        () => new BundleService(db, relationships, search).upsert(actor, options.url, { title: 'Rollback title' }),
        /Fixture rollback/,
      );
      assert.equal((await index.getDocument(id)).title, options.title);
      assert.equal((await repo.findOneByOrFail({ id })).title, options.title);

      const task = await index.addDocuments([{ id: 'invalid ID' }]);
      await assert.rejects(() => service.waitForTask(task.taskUid), /Meilisearch task/);
      await service.deleteIndex(uid, true);
      const saved = await bundles.upsert(actor, options.url, {
        title: 'Saved after failure',
        description: null,
        keywords: null,
      });
      assert.equal(saved.searchSynced, false);
      assert.equal((await repo.findOneByOrFail({ id })).title, 'Saved after failure');
      await search.configure();
      await search.sync([id]);
      const recovered = await index.getDocument(id);
      assert.equal(recovered.title, 'Saved after failure');
      assert.equal(recovered.description, '');
      assert.deepEqual(recovered.keywords, []);
      await bundles.deleteBundle(actor, options.url);
      await search.sync([id]);
      await assert.rejects(
        () => index.getDocument(id),
        (error) => error.cause?.code === 'document_not_found',
      );
      await search.rebuild();
      assert.equal((await index.getStats()).numberOfDocuments, 11);
    },
  );

  await t.test('import apply indexes new records and dry runs cause no search writes', async () => {
    const [provider] = JSON.parse(await readFile('data/OpenDSABooks.json', 'utf8'));
    const record = { ...provider, persistentID: 'https://example.test/phase6-import', title: 'Fixture import' };
    const input = JSON.stringify([record]);
    assert.equal((await importLocalBundles(db, input, false, search)).eligible, 1);
    assert.deepEqual(await ids({ query: record.title }), []);
    assert.equal((await importLocalBundles(db, input, true, search)).committed, 1);
    assert.deepEqual(await ids({ query: record.title }), [
      (await repo.findOneByOrFail({ persistentID: record.persistentID })).id,
    ]);
  });
});
