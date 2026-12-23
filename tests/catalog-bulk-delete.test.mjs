import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { once } from 'node:events';
import express from 'express';
import catalogRoutes from '../src/routes/catalog.ts';
import { bundleRelationships } from '../src/services/BundleRelationshipService.ts';
import { CatalogController } from '../src/controllers/CatalogController.ts';
import { AppDataSource } from '../src/db/data-source.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { ValidationResults } from '../src/db/entities/ValidationResults.ts';
import { meilisearchService } from '../src/services/MeilisearchService.ts';

// Real Express guards/controllers, scope resolver and search service. All DB/search I/O is isolated in memory.
// Never import app.ts or initialize a real DataSource. The transaction fixture stages writes and models locks.
const original = {
  repository: AppDataSource.getRepository,
  transaction: AppDataSource.transaction,
  relationshipTransaction: bundleRelationships.transaction,
  relationshipCleanup: bundleRelationships.removeIncoming,
  managerRepository: AppDataSource.manager.getRepository,
  initialize: AppDataSource.initialize,
  queryRunner: AppDataSource.createQueryRunner,
  index: meilisearchService.index,
  client: meilisearchService.client,
  deleteItem: meilisearchService.deleteItem,
  baseURL: process.env.baseURL,
  now: Date.now,
};
let server,
  base,
  records,
  indexed,
  validations,
  classifications,
  events,
  tasks,
  dbFailure,
  searchFailure,
  reads,
  searchQueries,
  incompleteSearch,
  onWait,
  onDeleteCommit,
  onBlockers,
  lockTail,
  transactionMode,
  now;
const unrelated = { tools: [{ id: 1 }], datasets: [{ id: 1 }], usage: [{ id: 1 }], ontology: [{ id: 1 }] };
const clone = (value) => structuredClone(value);
const fixture = (id, extra = {}) => ({
  id,
  persistentID: `urn:fixture:${id}`,
  title: `Exercise ${id}`,
  platform_name: 'OpenDSA',
  features: ['Practice'],
  keywords: ['Trees'],
  institution: ['Virginia Tech'],
  natural_language: ['English'],
  programming_language: ['Java'],
  ...extra,
});
const entity = (row) => Object.assign(new slc_item_catalog(), clone(row));
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

async function withLock(callback) {
  const previous = lockTail,
    release = deferred();
  lockTail = release.promise;
  await previous;
  try {
    return await callback();
  } finally {
    release.resolve();
  }
}
function repository(storage, locked = false) {
  return {
    async count() {
      assert.ok(!locked, 'execution coverage must come from the locked catalog, never a snapshot count');
      return storage.size;
    },
    createQueryBuilder(alias) {
      assert.equal(alias, 'item');
      assert.equal(locked, true);
      assert.equal(transactionMode, 'delete');
      const builder = {
        select(columns) {
          assert.deepEqual(columns, ['item.persistentID', 'item.id']);
          return this;
        },
        useIndex(index) {
          assert.equal(index, 'PRIMARY');
          return this;
        },
        orderBy(column, direction) {
          assert.equal(column, 'item.persistentID');
          assert.equal(direction, 'ASC');
          return this;
        },
        setLock(mode) {
          assert.equal(mode, 'pessimistic_write');
          return this;
        },
        async getMany() {
          events.push('db:catalog-lock');
          return [...storage.values()]
            .sort((a, b) => a.persistentID.localeCompare(b.persistentID))
            .map(({ id, persistentID }) => ({ id, persistentID }));
        },
      };
      return builder;
    },
    async find(options) {
      reads++;
      if (dbFailure === 'load') throw Error('Private SQL load failure');
      let rows = [...storage.values()];
      if (options?.where) {
        assert.deepEqual(Object.keys(options.where), ['id']);
        assert.equal(options.where.id.type, 'in');
        const ids = options.where.id.value;
        assert.ok(ids.every((id) => Number.isSafeInteger(id) && id > 0));
        rows = rows.filter((row) => ids.includes(row.id));
      }
      if (locked) {
        if (transactionMode === 'delete') assert.ok(events.includes('db:catalog-lock'));
        assert.deepEqual(options.lock, { mode: 'pessimistic_write' });
        events.push(`db:lock:${transactionMode}`);
      } else assert.equal(options?.lock, undefined);
      return rows.sort((a, b) => a.id - b.id).map(entity);
    },
    async remove(items, options) {
      assert.equal(locked, true);
      assert.equal(transactionMode, 'delete');
      assert.ok(Array.isArray(items));
      assert.deepEqual(options, { listeners: false }, 'bulk must not run AfterRemove before commit');
      for (const item of items) {
        assert.equal(item.constructor, slc_item_catalog);
        assert.equal(storage.get(item.id).persistentID, item.persistentID);
        if (validations.get(item.persistentID)) throw Error('Foreign-key restriction');
        storage.delete(item.id);
        if (dbFailure === 'remove') throw Error('Private SQL removal failure');
      }
      events.push(['db:remove', items.map((item) => item.id)]);
      return items;
    },
  };
}
function validationRepository(storage) {
  return {
    createQueryBuilder(alias) {
      assert.equal(alias, 'validation');
      let ids;
      const builder = {
        innerJoin(relation, target) {
          assert.equal(relation, 'validation.item');
          assert.equal(target, 'item');
          return this;
        },
        select() {
          return this;
        },
        addSelect() {
          return this;
        },
        groupBy() {
          return this;
        },
        orderBy() {
          return this;
        },
        where(condition, parameters) {
          assert.equal(condition, 'item.id IN (:...ids)');
          ids = parameters.ids;
          return this;
        },
        async getRawMany() {
          if (dbFailure === 'blockers') throw Error('Private validation query failure');
          await onBlockers?.();
          return ids.flatMap((id) => {
            const item = storage.get(id),
              count = item && validations.get(item.persistentID);
            return count ? [{ id: String(id), references: String(count) }] : [];
          });
        },
      };
      return builder;
    },
  };
}
before(async () => {
  now = original.now();
  Date.now = () => now;
  AppDataSource.initialize = AppDataSource.createQueryRunner = () => {
    throw Error('Real database access forbidden');
  };
  AppDataSource.getRepository = (model) => {
    assert.equal(model, slc_item_catalog, 'a request must never select another catalog repository');
    return repository(records);
  };
  AppDataSource.manager.getRepository = (model) => {
    assert.equal(model, ValidationResults);
    return validationRepository(records);
  };
  AppDataSource.transaction = async (isolationOrCallback, callback) => {
    const mode = typeof isolationOrCallback === 'string' ? 'cleanup' : 'delete';
    if (mode === 'cleanup') assert.equal(isolationOrCallback, 'REPEATABLE READ');
    const work = callback || isolationOrCallback;
    return withLock(async () => {
      transactionMode = mode;
      events.push(`db:begin:${mode}`);
      const staged = new Map([...records].map(([id, row]) => [id, clone(row)]));
      try {
        const result = await work({
          getRepository(model) {
            if (model === slc_item_catalog) return repository(staged, true);
            assert.equal(model, ValidationResults);
            return validationRepository(staged);
          },
        });
        if (dbFailure === 'commit' && mode === 'delete') throw Error('Private commit failure');
        if (mode === 'delete') {
          records = staged;
          classifications = classifications.filter((entry) =>
            [...records.values()].some((row) => row.persistentID === entry.item),
          );
        }
        events.push(`db:commit:${mode}`);
        if (mode === 'delete') await onDeleteCommit?.();
        return result;
      } catch (error) {
        events.push(`db:rollback:${mode}`);
        throw error;
      } finally {
        transactionMode = null;
      }
    });
  };
  bundleRelationships.transaction = (work) => AppDataSource.transaction(work);
  bundleRelationships.removeIncoming = async (_manager, catalog) => {
    assert.equal(transactionMode, 'delete');
    assert.equal(catalog, 'SLCItem');
  };
  const submit = async (ids) => {
    assert.equal(transactionMode, 'cleanup', 'bulk search cleanup holds absence locks, after the deletion commit');
    events.push(['search:submit', ids]);
    if (searchFailure === 'submit') throw Error('Private transport failure');
    const taskUid = tasks.length + 1;
    tasks.push({ taskUid, ids: [...ids] });
    return { taskUid, status: 'enqueued' };
  };
  meilisearchService.deleteItem = () => {
    throw Error('Bulk removal must suppress the best-effort entity hook');
  };
  meilisearchService.index = {
    deleteDocument: (id) => submit([id]),
    deleteDocuments: submit,
    async getSettings() {
      return { searchableAttributes: ['*'], pagination: { maxTotalHits: 1000 }, distinctAttribute: null };
    },
    async getDocuments({ offset, limit }) {
      return { results: [...indexed.values()].slice(offset, offset + limit).map(clone), total: indexed.size };
    },
    async search(query) {
      searchQueries++;
      if (searchFailure === 'query') throw Error('Private search query failure');
      const hits = [...indexed.values()]
        .filter((row) => row.title.toLowerCase().includes(query.toLowerCase()))
        .map(clone);
      return { hits, totalHits: incompleteSearch ? 1000 : hits.length, processingTimeMs: 1 };
    },
  };
  meilisearchService.client = {
    tasks: {
      async getTasks() {
        return { results: [] };
      },
      async waitForTask(uid, options) {
        assert.equal(transactionMode, 'cleanup');
        assert.deepEqual(options, { timeout: 10000, interval: 100 });
        events.push('search:wait');
        await onWait?.();
        if (searchFailure === 'timeout') throw Error('Private timeout details');
        if (searchFailure === 'failed' || searchFailure === 'canceled') return { status: searchFailure };
        const task = tasks.find((entry) => entry.taskUid === uid);
        task.ids.forEach((id) => indexed.delete(id));
        return { status: 'succeeded' };
      },
    },
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const role = req.get('x-test-role') || 'admin';
    req.oidc = {
      isAuthenticated: () => !['guest', 'stale'].includes(role),
      user: {
        sub: req.get('x-test-sub') ?? 'admin:1',
        'https://roles':
          role === 'malformed' ? 'admin' : role === 'object' ? { admin: true } : [role === 'stale' ? 'admin' : role],
      },
    };
    next();
  });
  app.use('/catalog', catalogRoutes);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.baseURL = base;
});
beforeEach(() => {
  now += 10 * 60 * 1000; // Expire prior test confirmations without reaching into controller state.
  records = new Map([1, 2, 3].map((id) => [id, fixture(id)]));
  indexed = new Map([...records].map(([id, row]) => [id, clone(row)]));
  validations = new Map();
  classifications = [
    { id: 1, item: 'urn:fixture:1' },
    { id: 3, item: 'urn:fixture:3' },
  ];
  events = [];
  tasks = [];
  dbFailure = searchFailure = '';
  reads = searchQueries = 0;
  incompleteSearch = false;
  onWait = onDeleteCommit = onBlockers = null;
  lockTail = Promise.resolve();
  transactionMode = null;
  process.env.baseURL = base;
});
after(async () => {
  AppDataSource.getRepository = original.repository;
  AppDataSource.transaction = original.transaction;
  bundleRelationships.transaction = original.relationshipTransaction;
  bundleRelationships.removeIncoming = original.relationshipCleanup;
  AppDataSource.manager.getRepository = original.managerRepository;
  AppDataSource.initialize = original.initialize;
  AppDataSource.createQueryRunner = original.queryRunner;
  meilisearchService.index = original.index;
  meilisearchService.client = original.client;
  meilisearchService.deleteItem = original.deleteItem;
  Date.now = original.now;
  if (original.baseURL === undefined) delete process.env.baseURL;
  else process.env.baseURL = original.baseURL;
  if (server) await new Promise((resolve) => server.close(resolve));
});
async function post(operation, body, headers = {}) {
  const response = await fetch(`${base}/catalog/bulk-delete/${operation}`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'X-SPLICE-CSRF': '1', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data, headers: response.headers };
}
const preview = (body = { scope: 'selected', ids: [1, 2] }, headers) => post('preview', body, headers);
const execute = (confirmationToken, extra = {}, headers) => post('execute', { confirmationToken, ...extra }, headers);
const recover = (recoveryToken, headers) => post('execute', { recoveryToken }, headers);

for (const [role, status] of [
  ['guest', 401],
  ['stale', 401],
  ['contributor', 403],
  ['administrator', 403],
  ['malformed', 403],
  ['object', 403],
]) {
  test(`${role} cannot preview, execute or recover`, async () => {
    const token = (await preview()).data.confirmationToken;
    const headers = { 'x-test-role': role };
    for (const response of [
      await preview(undefined, headers),
      await execute(token, {}, headers),
      await recover(token, headers),
    ]) {
      assert.equal(response.status, status);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    assert.equal(records.size, 3);
    assert.equal((await execute(token)).status, 200, 'rejected requests do not consume the owner token');
  });
}
test('both endpoints reuse exact-origin, JSON, custom-header and configured-origin checks', async () => {
  const token = (await preview()).data.confirmationToken;
  reads = 0;
  for (const headers of [
    { Origin: '' },
    { Origin: 'null' },
    { Origin: 'https://foreign.test' },
    { Origin: base.replace('127.0.0.1', 'localhost') },
    { 'X-SPLICE-CSRF': '' },
    { 'Content-Type': 'text/plain' },
    { 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    assert.equal((await preview(undefined, headers)).status, 403);
    assert.equal((await execute(token, {}, headers)).status, 403);
  }
  for (const configured of ['', 'not a URL', 'data:text/plain,invalid']) {
    process.env.baseURL = configured;
    assert.equal((await preview()).status, 503);
    assert.equal((await execute(token)).status, 503);
  }
  assert.equal(reads, 0);
  assert.deepEqual(events, []);
});
test('a missing stable subject cannot create or use confirmations', async () => {
  assert.equal((await preview(undefined, { 'x-test-sub': '' })).status, 403);
  assert.equal((await execute('x', {}, { 'x-test-sub': '' })).status, 403);
  assert.equal(reads, 0);
});
test('selected preview normalizes/deduplicates IDs, reports actual count, and performs no deletion', async () => {
  const response = await preview({ scope: 'selected', ids: [2, '001', 1, 2] });
  assert.equal(response.status, 200);
  assert.deepEqual(response.data.ids, [1, 2]);
  assert.equal(response.data.count, 2);
  assert.equal(response.data.catalog, 'SLC Item Catalog');
  assert.equal(response.data.scope, 'selected');
  assert.equal(response.data.canExecute, true);
  assert.deepEqual(response.data.blockers, []);
  assert.equal(Date.parse(response.data.expiresAt), now + 300000);
  assert.match(response.data.confirmationToken, /^[\w-]{43}$/);
  assert.equal(records.size, 3);
  assert.equal(indexed.size, 3);
  assert.deepEqual(events, []);
});
test('selected execution removes loaded entities, commits, then confirms only their search IDs', async () => {
  const token = (await preview()).data.confirmationToken;
  const response = await execute(token);
  assert.equal(response.status, 200);
  assert.equal(response.data.deleted, true);
  assert.equal(response.data.searchSynced, true);
  assert.deepEqual(response.data.ids, [1, 2]);
  assert.deepEqual([...records.keys()], [3]);
  assert.deepEqual([...indexed.keys()], [3]);
  assert.deepEqual(classifications, [{ id: 3, item: 'urn:fixture:3' }]);
  const commit = events.indexOf('db:commit:delete'),
    search = events.findIndex((entry) => Array.isArray(entry) && entry[0] === 'search:submit');
  assert.ok(commit >= 0 && commit < search);
  assert.ok(events.includes('search:wait'));
});
test('matching scope uses Phase 1 filtering across every client page', async () => {
  records = new Map(
    Array.from({ length: 82 }, (_, index) => [
      index + 1,
      fixture(index + 1, { platform_name: index < 81 ? 'OpenDSA' : 'Other' }),
    ]),
  );
  indexed = new Map([...records].map(([id, row]) => [id, clone(row)]));
  const response = await preview({ scope: 'matching', criteria: { tools: 'OpenDSA', page: '4', itemsPerPage: '10' } });
  assert.equal(response.status, 200);
  assert.equal(response.data.count, 81);
  assert.deepEqual(response.data.criteria.selectedFilters.tools, ['OpenDSA']);
  assert.equal((await execute(response.data.confirmationToken)).status, 200);
  assert.deepEqual([...records.keys()], [82]);
  assert.deepEqual([...indexed.keys()], [82]);
});
test('entire catalog ignores filters, needs exact acknowledgement, and preserves unrelated resources', async () => {
  const unchanged = clone(unrelated);
  searchFailure = 'query';
  const response = await preview({ scope: 'catalog', criteria: { query: 'unavailable', tools: ['Missing'] } });
  assert.equal(response.status, 200);
  assert.equal(response.data.count, 3);
  assert.equal(response.data.criteria, null);
  assert.equal(response.data.requiredAcknowledgement, 'DELETE SLC ITEM CATALOG');
  for (const acknowledgement of [undefined, '', 'delete slc item catalog', 'DELETE SLC ITEM CATALOG ']) {
    assert.equal((await execute(response.data.confirmationToken, { acknowledgement })).status, 400);
  }
  assert.equal(
    (await execute(response.data.confirmationToken, { acknowledgement: 'DELETE SLC ITEM CATALOG' })).status,
    200,
  );
  assert.equal(records.size, 0);
  assert.equal(indexed.size, 0);
  assert.equal(searchQueries, 0);
  assert.deepEqual(unrelated, unchanged);
  assert.equal(validations.size, 0);
});
for (const body of [
  { scope: 'selected', ids: [1, 2, 3] },
  { scope: 'matching', criteria: {} },
  { scope: 'matching', criteria: { tools: 'OpenDSA' } },
]) {
  test(`${JSON.stringify(body)} requires acknowledgement when it covers the entire catalog`, async () => {
    const response = await preview(body);
    assert.equal(response.status, 200);
    assert.equal(response.data.scope, body.scope);
    assert.deepEqual(response.data.ids, [1, 2, 3]);
    assert.equal(response.data.requiredAcknowledgement, 'DELETE SLC ITEM CATALOG');
    for (const acknowledgement of [undefined, '', 'delete slc item catalog', 'DELETE SLC ITEM CATALOG ']) {
      assert.equal((await execute(response.data.confirmationToken, { acknowledgement })).status, 400);
      assert.equal(records.size, 3);
      assert.equal(tasks.length, 0);
    }
    assert.equal(
      (await execute(response.data.confirmationToken, { acknowledgement: 'DELETE SLC ITEM CATALOG' })).status,
      200,
    );
    assert.equal(records.size, 0);
    assert.equal(indexed.size, 0);
  });
}
test('a partial selection that becomes the entire catalog requires a fresh acknowledged preview', async () => {
  const response = await preview();
  assert.equal(response.data.requiredAcknowledgement, null);
  records.delete(3);
  indexed.delete(3);
  const rejected = await execute(response.data.confirmationToken);
  assert.equal(rejected.status, 409);
  assert.match(rejected.data.message, /entire catalog.*new preview/);
  assert.deepEqual([...records.keys()], [1, 2]);
  assert.equal(tasks.length, 0);
  const reviewed = await preview();
  assert.equal(reviewed.data.requiredAcknowledgement, 'DELETE SLC ITEM CATALOG');
  assert.equal((await execute(reviewed.data.confirmationToken)).status, 400);
  assert.equal(
    (await execute(reviewed.data.confirmationToken, { acknowledgement: 'DELETE SLC ITEM CATALOG' })).status,
    200,
  );
});
test('an acknowledged full selection stays frozen when new catalog records appear', async () => {
  const response = await preview({ scope: 'selected', ids: [1, 2, 3] });
  records.set(99, fixture(99));
  indexed.set(99, fixture(99));
  assert.equal((await execute(response.data.confirmationToken)).status, 400);
  assert.equal(
    (await execute(response.data.confirmationToken, { acknowledgement: 'DELETE SLC ITEM CATALOG' })).status,
    200,
  );
  assert.deepEqual([...records.keys()], [99]);
  assert.deepEqual([...indexed.keys()], [99]);
});
test('invalid IDs, missing IDs and invalid payloads never silently narrow or broaden scope', async () => {
  for (const id of [0, -1, 1.5, '1e2', '2junk', true, null, {}, 'urn:fixture:1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await preview({ scope: 'selected', ids: [1, id] })).status, 400);
  }
  assert.equal(reads, 0);
  assert.equal((await preview({ scope: 'selected', ids: [1, 999] })).status, 409);
  for (const body of [
    null,
    [],
    {},
    { scope: 'selected', ids: [] },
    { scope: 'selected', ids: '1,2' },
    { scope: 'selected', ids: [1], criteria: {} },
    { scope: 'selected', ids: [1], catalog_type: 'dataset_catalog' },
    { scope: 'selected', ids: [1], count: 999 },
    { scope: 'matching', criteria: null },
    { scope: 'matching', criteria: [] },
    { scope: 'matching', criteria: { toolz: 'Other' } },
    { scope: 'matching', criteria: { tools: {} } },
    { scope: 'catalog', ids: [1] },
    { scope: 'other' },
  ]) {
    assert.equal((await preview(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(records.size, 3);
  assert.deepEqual(events, []);
});
test('empty matching and entire-catalog scopes have no executable confirmation', async () => {
  const filtered = await preview({ scope: 'matching', criteria: { tools: 'Missing' } });
  assert.equal(filtered.status, 409);
  assert.equal(filtered.data.count, 0);
  assert.equal(filtered.data.confirmationToken, null);
  records.clear();
  const all = await preview({ scope: 'catalog' });
  assert.equal(all.status, 409);
  assert.equal(all.data.count, 0);
  assert.equal(all.data.confirmationToken, null);
});
test('failed, truncated and stale text scopes are rejected through the existing resolver', async () => {
  searchFailure = 'query';
  assert.equal((await preview({ scope: 'matching', criteria: { query: 'Exercise' } })).status, 503);
  searchFailure = '';
  incompleteSearch = true;
  assert.equal((await preview({ scope: 'matching', criteria: { query: 'Exercise' } })).status, 409);
  incompleteSearch = false;
  indexed.get(1).title = 'Stale Exercise';
  assert.equal((await preview({ scope: 'matching', criteria: { query: 'Exercise' } })).status, 409);
  assert.equal(records.size, 3);
  assert.deepEqual(events, []);
});
test('complete text matching freezes the same verified metadata returned by Phase 1', async () => {
  const response = await preview({ scope: 'matching', criteria: { query: 'Exercise', features: 'Practice' } });
  assert.equal(response.status, 200);
  assert.equal(response.data.count, 3);
  assert.equal(response.data.requiredAcknowledgement, 'DELETE SLC ITEM CATALOG');
  assert.equal(
    (await execute(response.data.confirmationToken, { acknowledgement: 'DELETE SLC ITEM CATALOG' })).status,
    200,
  );
});
test('matching metadata changed during preview is rejected at execution', async () => {
  onBlockers = () => {
    records.get(1).platform_name = 'Changed after resolution';
  };
  const response = await preview({ scope: 'matching', criteria: { tools: 'OpenDSA' } });
  onBlockers = null;
  assert.equal(response.status, 200);
  assert.equal(
    (await execute(response.data.confirmationToken, { acknowledgement: 'DELETE SLC ITEM CATALOG' })).status,
    409,
  );
  assert.equal(records.size, 3);
  assert.equal(indexed.size, 3);
});
test('forged, reused, cross-user, expired and post-restart tokens fail closed', async () => {
  const token = (await preview()).data.confirmationToken;
  assert.equal((await execute('A'.repeat(43))).status, 409);
  assert.equal((await execute(token, {}, { 'x-test-sub': 'admin:2' })).status, 403);
  const fresh = new CatalogController();
  const res = {
    statusCode: 200,
    status(value) {
      this.statusCode = value;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
  };
  await fresh.executeBulkDeletion({ body: { confirmationToken: token }, oidc: { user: { sub: 'admin:1' } } }, res);
  assert.equal(res.statusCode, 409);
  assert.equal(records.size, 3);
  now += 300001;
  assert.equal((await execute(token)).status, 409);
  const next = (await preview()).data.confirmationToken;
  assert.equal((await execute(next)).status, 200);
  assert.equal((await execute(next)).status, 409);
});
test('concurrent execution submits only one deletion and one search task', async () => {
  const token = (await preview()).data.confirmationToken;
  const responses = await Promise.all([execute(token), execute(token)]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  assert.equal(tasks.length, 1);
  assert.equal(events.filter((entry) => Array.isArray(entry) && entry[0] === 'db:remove').length, 1);
});
test('execution cannot replace frozen IDs or criteria with a broader scope', async () => {
  const token = (await preview({ scope: 'selected', ids: [1] })).data.confirmationToken;
  for (const extra of [{ ids: [1, 2, 3] }, { scope: 'catalog' }, { criteria: {} }, { count: 999 }]) {
    assert.equal((await execute(token, extra)).status, 400);
  }
  assert.equal((await execute(token)).status, 200);
  assert.deepEqual([...records.keys()], [2, 3]);
});
for (const change of ['edit', 'identity', 'missing'])
  test(`${change} between preview and execute rejects the entire operation`, async () => {
    const token = (await preview()).data.confirmationToken;
    if (change === 'edit') records.get(2).description = 'Concurrent edit';
    if (change === 'identity') records.get(2).persistentID = 'urn:replacement';
    if (change === 'missing') records.delete(2);
    const response = await execute(token);
    assert.equal(response.status, 409);
    assert.ok(records.has(1));
    assert.equal(indexed.size, 3);
    assert.ok(events.includes('db:rollback:delete'));
    assert.equal(tasks.length, 0);
    assert.equal((await execute(token)).status, 409, 'failed execution still consumes its token');
  });
test('records inserted after entire-catalog preview are never added to the confirmed target', async () => {
  const token = (await preview({ scope: 'catalog' })).data.confirmationToken;
  records.set(99, fixture(99));
  indexed.set(99, fixture(99));
  assert.equal((await execute(token, { acknowledgement: 'DELETE SLC ITEM CATALOG' })).status, 200);
  assert.deepEqual([...records.keys()], [99]);
  assert.deepEqual([...indexed.keys()], [99]);
});
test('validation references block preview and references added later block execution', async () => {
  validations.set('urn:fixture:1', 2);
  const blocked = await preview();
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.count, 2);
  assert.deepEqual(blocked.data.blockers, [{ type: 'validation-history', id: 1, references: 2 }]);
  assert.equal(blocked.data.confirmationToken, null);
  validations.clear();
  const token = (await preview()).data.confirmationToken;
  validations.set('urn:fixture:2', 1);
  assert.equal((await execute(token)).status, 409);
  assert.equal(validations.size, 1);
  assert.equal(records.size, 3);
  assert.equal(indexed.size, 3);
});
for (const failure of ['load', 'remove', 'commit'])
  test(`${failure} failure rolls back and never submits index deletion`, async () => {
    const token = (await preview()).data.confirmationToken;
    dbFailure = failure;
    const response = await execute(token);
    assert.equal(response.status, 500);
    assert.equal(response.data.deleted, undefined);
    assert.doesNotMatch(response.data.message, /Private|SQL/);
    assert.equal(records.size, 3);
    assert.equal(indexed.size, 3);
    assert.equal(tasks.length, 0);
    assert.equal(classifications.length, 2);
    assert.ok(events.includes('db:rollback:delete'));
  });
test('unavailable validation metadata cannot produce an executable preview', async () => {
  dbFailure = 'blockers';
  const response = await preview();
  assert.equal(response.status, 503);
  assert.equal(response.data.confirmationToken, undefined);
  assert.equal(records.size, 3);
});
for (const failure of ['submit', 'failed', 'canceled', 'timeout'])
  test(`${failure} search cleanup reports database success and permits search-only recovery`, async () => {
    const token = (await preview()).data.confirmationToken;
    searchFailure = failure;
    const partial = await execute(token);
    assert.equal(partial.status, 502);
    assert.equal(partial.data.deleted, true);
    assert.equal(partial.data.searchSynced, false);
    assert.deepEqual(partial.data.ids, [1, 2]);
    assert.equal(records.size, 1);
    assert.equal(indexed.size, 3);
    assert.ok(partial.data.recoveryToken);
    assert.equal((await execute(token)).status, 409);
    searchFailure = '';
    const removals = events.filter((entry) => Array.isArray(entry) && entry[0] === 'db:remove').length;
    const recovered = await recover(partial.data.recoveryToken);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.data.recovered, true);
    assert.equal(events.filter((entry) => Array.isArray(entry) && entry[0] === 'db:remove').length, removals);
    assert.deepEqual([...records.keys()], [3]);
    assert.deepEqual([...indexed.keys()], [3]);
    assert.equal((await recover(partial.data.recoveryToken)).status, 409);
  });
test('success waits for task completion and recovery refuses IDs that currently exist', async () => {
  const token = (await preview()).data.confirmationToken;
  const waiting = deferred(),
    release = deferred();
  onWait = async () => {
    waiting.resolve();
    await release.promise;
  };
  let finished = false;
  const executing = execute(token).then((result) => {
    finished = true;
    return result;
  });
  await waiting.promise;
  assert.equal(finished, false);
  assert.deepEqual([...records.keys()], [3]);
  assert.equal(indexed.size, 3);
  searchFailure = 'failed';
  release.resolve();
  const partial = await executing;
  onWait = null;
  searchFailure = '';
  records.set(1, fixture(1, { persistentID: 'urn:new:1' }));
  indexed.set(1, clone(records.get(1)));
  const taskCount = tasks.length;
  const response = await recover(partial.data.recoveryToken);
  assert.equal(response.status, 409);
  assert.match(response.data.message, /existing catalog records/);
  assert.equal(tasks.length, taskCount);
  assert.equal(indexed.get(1).persistentID, 'urn:new:1');
});
test('an ID recreated after deletion commit is not removed from search', async () => {
  const token = (await preview()).data.confirmationToken;
  onDeleteCommit = () => {
    records.set(1, fixture(1, { persistentID: 'urn:new:1' }));
    indexed.set(1, clone(records.get(1)));
  };
  const response = await execute(token);
  assert.equal(response.status, 502);
  assert.equal(response.data.deleted, true);
  assert.equal(tasks.length, 0);
  assert.equal(indexed.get(1).persistentID, 'urn:new:1');
});
test('recovery tokens cannot be swapped with delete tokens or used by another subject', async () => {
  const token = (await preview()).data.confirmationToken;
  assert.equal((await recover(token)).status, 409);
  searchFailure = 'failed';
  const partial = await execute(token);
  assert.equal((await execute(partial.data.recoveryToken)).status, 409);
  assert.equal((await recover(partial.data.recoveryToken, { 'x-test-sub': 'other' })).status, 403);
  const again = await recover(partial.data.recoveryToken);
  assert.equal(again.status, 502);
  assert.ok(again.data.recoveryToken);
  assert.notEqual(again.data.recoveryToken, partial.data.recoveryToken);
  assert.equal((await recover(partial.data.recoveryToken)).status, 409);
  now += 300001;
  assert.equal((await recover(again.data.recoveryToken)).status, 409);
});
test('confirmation capacity is bounded and expired entries are reclaimed', async () => {
  for (let index = 0; index < 5; index++) assert.equal((await preview()).status, 200);
  assert.equal((await preview()).status, 503);
  now += 300001;
  assert.equal((await preview()).status, 200);
});
test('catalog and confirmation-record budgets reject oversize scopes without truncating', async () => {
  records = new Map(Array.from({ length: 5001 }, (_, index) => [index + 1, fixture(index + 1)]));
  assert.equal((await preview({ scope: 'catalog' })).status, 413);
  records.delete(5001);
  assert.equal((await preview({ scope: 'catalog' }, { 'x-test-sub': 'admin:one' })).status, 200);
  assert.equal((await preview({ scope: 'catalog' }, { 'x-test-sub': 'admin:two' })).status, 200);
  assert.equal((await preview({ scope: 'catalog' }, { 'x-test-sub': 'admin:three' })).status, 503);
  assert.equal(records.size, 5000);
  assert.deepEqual(events, []);
});
test('recovery holds absence locks through confirmation, so a concurrent reinsert waits', async () => {
  const token = (await preview()).data.confirmationToken;
  searchFailure = 'failed';
  const partial = await execute(token);
  searchFailure = '';
  const waiting = deferred(),
    release = deferred();
  onWait = async () => {
    waiting.resolve();
    await release.promise;
  };
  const recovering = recover(partial.data.recoveryToken);
  await waiting.promise;
  let inserted = false;
  const insert = withLock(async () => {
    records.set(1, fixture(1, { persistentID: 'urn:new:1' }));
    inserted = true;
  });
  await Promise.resolve();
  assert.equal(inserted, false);
  release.resolve();
  assert.equal((await recovering).status, 200);
  await insert;
  assert.equal(records.get(1).persistentID, 'urn:new:1');
});
test('a single selected item uses confirmed cleanup and explicit batch service rejects invalid IDs', async () => {
  const token = (await preview({ scope: 'selected', ids: [2] })).data.confirmationToken;
  assert.equal((await execute(token)).status, 200);
  assert.deepEqual(tasks[0].ids, [2]);
  assert.deepEqual([...records.keys()], [1, 3]);
  const taskCount = tasks.length;
  for (const ids of [[], [0], [1.5], [-1], ['1'], [NaN]])
    await assert.rejects(meilisearchService.deleteDocuments(ids, true));
  assert.equal(tasks.length, taskCount);
});
