import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { AppDataSource } from '../src/db/data-source.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { OntologyClasses } from '../src/db/entities/OntologyClass.ts';
import { OntologyRelations } from '../src/db/entities/OntologyRelation.ts';
import { SearchController } from '../src/controllers/SearchController.ts';
import { OntologyController } from '../src/controllers/OntologyController.ts';
import { meilisearchService, MeilisearchService } from '../src/services/MeilisearchService.ts';
import { CatalogScopeError, parseCatalogCriteria } from '../src/utils/catalogSearch.ts';

// No application startup, real repository, search transport, migrations or writes.
const original = {
  repository: AppDataSource.getRepository,
  initialize: AppDataSource.initialize,
  runner: AppDataSource.createQueryRunner,
  search: meilisearchService.search,
  scope: meilisearchService.searchScope,
};
let rows,
  hits,
  documents,
  settings,
  totalHits,
  task,
  taskChanges,
  activeTasks,
  failure,
  reads,
  requests,
  ontologyFailure,
  processingTime;
const controller = new SearchController();
const fixture = (id, extra = {}) => ({
  id,
  persistentID: `urn:fixture:${id}`,
  title: `Exercise ${id}`,
  platform_name: 'OpenDSA',
  features: ['Practice'],
  keywords: ['Binary Trees'],
  natural_language: ['English'],
  programming_language: ['Java'],
  institution: ['Virginia Tech'],
  ...extra,
});
const clone = (value) => structuredClone(value);
const classes = [
  { id: 1, label: 'Data_Structures', is_active: true },
  { id: 2, label: 'Trees', is_active: true },
  { id: 3, label: 'Binary_Trees', is_active: true },
  { id: 4, label: 'root', is_active: true },
];
const relations = [
  [1, 2],
  [2, 3],
].map(([a, b]) => ({
  parent_class: classes.find((node) => node.id === a),
  child_class: classes.find((node) => node.id === b),
}));
function response() {
  return {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
    render(view, data) {
      this.view = view;
      this.data = data;
      return this;
    },
  };
}
function engine() {
  const service = new MeilisearchService();
  service.index = {
    async getSettings() {
      if (failure === 'settings') throw Error('settings unavailable');
      return clone(settings);
    },
    async search(query, options) {
      requests.push({ query, options });
      if (failure === 'search') throw Error('search unavailable');
      return { hits: clone(hits), totalHits: totalHits ?? hits.length, processingTimeMs: processingTime };
    },
    async getDocuments(options) {
      requests.push({ documents: options });
      if (failure === 'documents') throw Error('documents unavailable');
      return {
        results: clone(documents.slice(options.offset, options.offset + options.limit)),
        total: documents.length,
      };
    },
  };
  service.client = {
    tasks: {
      async getTasks(options) {
        if (failure === 'tasks') throw Error('tasks unavailable');
        if (options.statuses) return { results: activeTasks ? [{ uid: 9, status: 'enqueued' }] : [] };
        const uid = taskChanges ? ++taskChanges : 1;
        return { results: [{ uid, status: task }] };
      },
    },
  };
  return service;
}
beforeEach(() => {
  rows = [
    fixture(1),
    fixture(2, {
      platform_name: 'CodeCheck',
      features: ['Quiz'],
      keywords: ['Arrays'],
      natural_language: ['Spanish'],
      programming_language: ['Python'],
      institution: ['Other'],
    }),
    fixture(3, { features: ['Quiz'], keywords: ['Trees'] }),
  ];
  hits = clone(rows);
  documents = clone(rows);
  settings = { pagination: { maxTotalHits: 1000 }, searchableAttributes: ['*'], distinctAttribute: null };
  totalHits = undefined;
  task = 'succeeded';
  taskChanges = activeTasks = 0;
  failure = '';
  reads = 0;
  requests = [];
  ontologyFailure = false;
  processingTime = 1;
  AppDataSource.initialize = AppDataSource.createQueryRunner = () => {
    throw Error('Real database access forbidden');
  };
  AppDataSource.getRepository = (model) => {
    if (model === OntologyClasses || model === OntologyRelations)
      return {
        find: async () => {
          if (ontologyFailure) throw Error('Ontology unavailable');
          return clone(model === OntologyClasses ? classes : relations);
        },
      };
    assert.equal(model, slc_item_catalog, 'matching cannot select another catalog repository');
    return {
      find: async () => {
        reads++;
        return clone(rows);
      },
    };
  };
  meilisearchService.search = async () => {
    if (failure === 'search') throw Error('search unavailable');
    return clone(hits);
  };
  meilisearchService.searchScope = (...args) => engine().searchScope(...args);
});
after(() => {
  AppDataSource.getRepository = original.repository;
  AppDataSource.initialize = original.initialize;
  AppDataSource.createQueryRunner = original.runner;
  meilisearchService.search = original.search;
  meilisearchService.searchScope = original.scope;
});

test('no criteria resolves all actual SLC IDs without touching Meilisearch', async () => {
  failure = 'search';
  assert.deepEqual((await controller.resolveAllMatchingIds({})).ids, [1, 2, 3]);
  assert.equal(requests.length, 0);
});
for (const [parameters, expected] of [
  [{ tools: 'OpenDSA' }, [1, 3]],
  [{ tool: 'CodeCheck' }, [2]],
  [{ tools: ['OpenDSA', 'CodeCheck'] }, [1, 2, 3]],
  [{ features: ['Practice', 'Quiz'] }, [1, 2, 3]],
  [{ tools: ['OpenDSA', 'CodeCheck'], features: 'Practice' }, [1]],
  [{ natural_language: 'Spanish' }, [2]],
  [{ programming_language: 'Python' }, [2]],
  [{ institution: 'Other' }, [2]],
  [{ keywords: 'Trees' }, [1, 3]],
  [{ keywords: 'Data Structures', features: 'Practice' }, [1]],
  [{ keyword: ' bINary TREES ' }, [1]],
  [{ keywords: 'Trees', keyword: 'TREES' }, [3]],
  [{ tools: 'Missing' }, []],
])
  test(`matching ${JSON.stringify(parameters)} preserves interactive semantics`, async () => {
    const scope = await controller.resolveAllMatchingIds(parameters);
    assert.deepEqual(scope.ids, expected);
    assert.equal(scope.count, expected.length);
  });

test('Untagged remains a literal feature, not a new missing-feature predicate', async () => {
  rows = [fixture(1, { features: [] }), fixture(2, { features: ['Untagged'] })];
  assert.deepEqual((await controller.resolveAllMatchingIds({ features: 'Untagged' })).ids, [2]);
});
test('legacy semicolon fields and JSON keywords retain interactive parsing', async () => {
  rows = [fixture(1, { keywords: '["Binary Trees", "Arrays"]', features: 'Quiz;Practice' })];
  assert.deepEqual((await controller.resolveAllMatchingIds({ features: 'Practice', keyword: 'arrays' })).ids, [1]);
});
test('shared ontology construction keeps exclusions, display labels and descendants', async () => {
  const tree = await new OntologyController().loadOntologyTree();
  assert.equal(tree.length, 1);
  assert.equal(tree[0].label, 'Data Structures');
  assert.equal(tree[0].children[0].children[0].label, 'Binary Trees');
});
test('text search and filters preserve ranking while resolving current database entities', async () => {
  hits = [clone(rows[2]), clone(rows[0])];
  const scope = await controller.resolveAllMatchingIds({
    query: '  binary   tree ',
    tools: 'OpenDSA',
    features: 'Practice',
  });
  assert.deepEqual(scope.ids, [1]);
  assert.equal(scope.criteria.query, 'binary tree');
  assert.deepEqual(requests[0].options, { page: 1, hitsPerPage: 1000, matchingStrategy: 'all' });
});
test('empty text results are complete only after index coverage verification', async () => {
  hits = [];
  assert.deepEqual((await controller.resolveAllMatchingIds({ terms: 'absent' })).ids, []);
});
test('scope ignores every UI page and page size and derives its count from resolved IDs', async () => {
  rows = Array.from({ length: 81 }, (_, index) => fixture(index + 1));
  for (const page of ['1', '2', '9']) {
    const scope = await controller.resolveAllMatchingIds({ tools: 'OpenDSA', page, itemsPerPage: '25' });
    assert.equal(scope.count, 81);
    assert.deepEqual(
      scope.ids,
      rows.map((row) => row.id),
    );
  }
});
test('numeric IDs are normalized and exact duplicates are deduplicated', async () => {
  rows = [fixture(1), fixture('001', { persistentID: 'urn:fixture:1', title: 'Exercise 1' })];
  assert.deepEqual((await controller.resolveAllMatchingIds({})).ids, [1]);
});
test('invalid IDs or conflicting duplicates cannot produce an authoritative selection', async () => {
  for (const id of [null, true, {}, '1e2', '2junk', -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    rows = [fixture(id)];
    await assert.rejects(controller.resolveAllMatchingIds({}), /invalid numeric identifier/);
  }
  rows = [fixture(1), fixture(1, { persistentID: 'different' })];
  await assert.rejects(controller.resolveAllMatchingIds({}), /conflicting duplicate/);
});
test('malformed scope parameters fail before repository or search access', async () => {
  for (const parameters of [
    { tools: {} },
    { tools: [[]] },
    { tools: [] },
    { tools: [''] },
    { features: true },
    { keywords: null },
    { tools: Array(101).fill('x') },
    { query: [] },
    { query: null },
    { terms: {} },
    { query: 'x'.repeat(501) },
    { query: 'tree', terms: 'array' },
    { keyword: [] },
    { keyword: ' ' },
    { catalog_type: 'dataset_catalog' },
    { filters: { platform_name: 'OpenDSA' } },
    { toolz: 'OpenDSA' },
    { count: 999 },
  ])
    await assert.rejects(controller.resolveAllMatchingIds(parameters), CatalogScopeError);
  assert.equal(reads, 0);
  assert.equal(requests.length, 0);
});
test('unavailable ontology never drops a keyword predicate', async () => {
  ontologyFailure = true;
  await assert.rejects(controller.resolveAllMatchingIds({ keywords: 'Trees' }), /Ontology unavailable/);
  assert.equal(reads, 0);
});
for (const unavailable of ['settings', 'search', 'documents', 'tasks']) {
  test(`failed Meilisearch ${unavailable} request cannot fall back to all catalog records`, async () => {
    failure = unavailable;
    await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /unavailable/);
  });
}
for (const size of [999, 1000, 1200]) {
  test(`${size} text matches are ${size < 1000 ? 'complete' : 'incomplete'} at the unchanged 1000 ceiling`, async () => {
    rows = Array.from({ length: size }, (_, index) => fixture(index + 1));
    documents = clone(rows);
    hits = clone(rows.slice(0, 1000));
    totalHits = Math.min(size, 1000);
    const scope = await controller.resolveMatchingItems({ query: 'tree' });
    assert.equal(scope.complete, size < 1000);
    if (size >= 1000) await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /ceiling/);
  });
}
test('a lower live ceiling and missing exact-total metadata also fail closed', async () => {
  settings.pagination.maxTotalHits = 3;
  await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /ceiling/);
  settings.pagination = {};
  await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /ceiling/);
  settings.pagination.maxTotalHits = 1000;
  totalHits = 5;
  await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /ceiling/);
});
test('filtering a capped collection to a small subset never makes it complete', async () => {
  totalHits = 1000;
  await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree', tools: 'CodeCheck' }), /ceiling/);
});
test('search cutoff or missing timing metadata cannot establish a complete scope', async () => {
  for (const time of [1500, 1600, undefined]) {
    processingTime = time;
    await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /cutoff/);
  }
  processingTime = 10;
  settings.searchCutoffMs = 10;
  await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /cutoff/);
});
test('index coverage audit spans document pages without bypassing the text-result ceiling', async () => {
  rows = Array.from({ length: 1100 }, (_, index) => fixture(index + 1));
  documents = clone(rows);
  hits = [clone(rows[1099])];
  assert.deepEqual((await controller.resolveAllMatchingIds({ query: 'tree' })).ids, [1100]);
  assert.deepEqual(
    requests.filter((request) => request.documents).map((request) => request.documents.offset),
    [0, 1000],
  );
});
test('missing, ghost, stale and malformed indexed documents prevent destructive use', async () => {
  for (const mutate of [
    () => documents.pop(),
    () => documents.push(fixture(99)),
    () => {
      documents[0].title = 'Stale title';
    },
    () => {
      documents[0].id = 'bad';
    },
    () => {
      documents[0] = clone(documents[1]);
    },
    () => {
      hits[0].title = 'Stale hit';
    },
    () => {
      hits[0] = clone(hits[1]);
    },
  ]) {
    documents = clone(rows);
    hits = clone(rows);
    mutate();
    await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /index|indexed/i);
  }
});
test('explicit searchable attributes still verify identity, search and filter metadata', async () => {
  settings.searchableAttributes = ['title'];
  assert.equal((await controller.resolveMatchingItems({ query: 'tree' })).complete, true);
  documents[0].institution = ['Changed'];
  await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /stale/);
});
test('pending, failed, canceled or changing tasks never establish completeness', async () => {
  for (const status of ['enqueued', 'processing', 'failed', 'canceled']) {
    task = status;
    await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /tasks/);
  }
  task = 'succeeded';
  taskChanges = 1;
  await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /tasks/);
  taskChanges = 0;
  activeTasks = 1;
  await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /tasks/);
});
test('a database change during verification invalidates the resolved scope', async () => {
  const search = meilisearchService.searchScope;
  meilisearchService.searchScope = async (...args) => {
    const result = await search(...args);
    rows[0].title = 'Concurrent edit';
    return result;
  };
  await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /changed during/);
});
test('distinct search settings are rejected rather than silently omitting matching records', async () => {
  settings.distinctAttribute = 'title';
  await assert.rejects(controller.resolveAllMatchingIds({ query: 'tree' }), /distinct/);
});
test('HTML and interactive endpoints use identical descendant and clicked-keyword matching', async () => {
  const parameters = { tools: ['OpenDSA', 'CodeCheck'], keywords: 'Trees', keyword: 'binary trees' };
  const html = response(),
    json = response();
  await controller.searchCatalog({ query: parameters, originalUrl: '/catalog' }, html);
  await controller.searchCatalogResults({ query: parameters }, json);
  assert.deepEqual(html.data.results, json.body.results);
  assert.deepEqual(
    json.body.results.map((row) => row.id),
    [1],
  );
  assert.equal(json.body.scope.count, 1);
});
test('public search failure is a narrow 503 correction, never an all-catalog fallback', async () => {
  failure = 'search';
  const html = response(),
    json = response();
  await controller.searchCatalog({ query: { query: 'tree' }, originalUrl: '/catalog' }, html);
  await controller.searchCatalogResults({ query: { terms: 'tree' } }, json);
  assert.equal(html.statusCode, 503);
  assert.equal(html.view, undefined);
  assert.equal(json.statusCode, 503);
  assert.equal(json.body.results, undefined);
  assert.equal(reads, 0);
});
test('public text hits remain displayable but cannot claim destructive-scope completeness', async () => {
  const res = response();
  await controller.searchCatalogResults({ query: { terms: 'tree', features: 'Practice' } }, res);
  assert.deepEqual(
    res.body.results.map((row) => row.id),
    [1],
  );
  assert.equal(res.body.scope.complete, false);
});
