import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { once } from 'node:events';
import express from 'express';
import catalogRoutes from '../src/routes/catalog.ts';
import { AppDataSource } from '../src/db/data-source.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { meilisearchService, MeilisearchService } from '../src/services/MeilisearchService.ts';
import { bundleRelationships } from '../src/services/BundleRelationshipService.ts';

// No database connection or real search index is used by this suite.
const original = {
  repository: AppDataSource.getRepository,
  relationshipTransaction: bundleRelationships.transaction,
  relationshipCleanup: bundleRelationships.removeIncoming,
  deleteItem: meilisearchService.deleteItem,
  deleteDocument: meilisearchService.deleteDocument,
  baseURL: process.env.baseURL,
};
let server, base, records, indexed, calls, databaseFailure, searchFailure;
before(async () => {
  AppDataSource.getRepository = (entity) => {
    assert.equal(entity, slc_item_catalog, 'the request body must never select a repository');
    return {
      async findOne({ where, lock }) {
        assert.deepEqual(lock, { mode: 'pessimistic_write' });
        calls.push(['find', where]);
        const record = records.get(where.id);
        return record ? Object.assign(new slc_item_catalog(), record) : null;
      },
      async remove(item, options) {
        assert.deepEqual(options, { listeners: false });
        calls.push(['remove', item.id, item.persistentID]);
        if (databaseFailure) throw new Error('Fixture database failure');
        records.delete(item.id);
      },
    };
  };
  bundleRelationships.transaction = (work) => work({ getRepository: AppDataSource.getRepository });
  bundleRelationships.removeIncoming = async (_manager, catalog, [item]) => {
    calls.push(['membership', catalog, item.id]);
  };
  meilisearchService.deleteItem = async (id) => {
    calls.push(['hook', id]);
    if (!searchFailure) indexed.delete(id);
  };
  meilisearchService.deleteDocument = async (id, wait) => {
    calls.push(['index', id, wait]);
    if (searchFailure) throw new Error('Fixture search failure');
    indexed.delete(id);
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const role = req.get('x-test-role') || 'anonymous';
    req.oidc = {
      isAuthenticated: () => role !== 'anonymous',
      user: role === 'anonymous' ? undefined : { 'https://roles': role === 'malformed' ? 'not-an-admin' : [role] },
    };
    next();
  });
  app.use('/catalog', catalogRoutes);
  server = app.listen(0, '127.0.0.1');
  // Reject startup errors (e.g. sandbox EPERM), rather than waiting forever.
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.baseURL = base;
});
beforeEach(() => {
  records = new Map(
    [41, 42, 43].map((id) => [
      id,
      { id, persistentID: `https://fixture.test/item/${id}?a=1#part`, title: `Exercise ${id}` },
    ]),
  );
  indexed = new Set(records.keys());
  calls = [];
  databaseFailure = searchFailure = false;
  process.env.baseURL = base;
});
after(async () => {
  AppDataSource.getRepository = original.repository;
  bundleRelationships.transaction = original.relationshipTransaction;
  bundleRelationships.removeIncoming = original.relationshipCleanup;
  meilisearchService.deleteItem = original.deleteItem;
  meilisearchService.deleteDocument = original.deleteDocument;
  if (original.baseURL === undefined) delete process.env.baseURL;
  else process.env.baseURL = original.baseURL;
  if (server) await new Promise((resolve) => server.close(resolve));
});
function remove(id = 42, headers = {}, body = '{}') {
  return fetch(`${base}/catalog/${id}`, {
    method: 'POST',
    headers: {
      'x-test-role': 'admin',
      Origin: base,
      'Content-Type': 'application/json',
      'X-SPLICE-CSRF': '1',
      ...headers,
    },
    body,
  });
}

test('anonymous and non-admin direct requests cannot reach persistence', async () => {
  for (const [role, status] of [
    ['anonymous', 401],
    ['contributor', 403],
    ['malformed', 403],
  ]) {
    assert.equal((await remove(42, { 'x-test-role': role })).status, status);
  }
  assert.deepEqual(calls, []);
  assert.equal(records.size, 3);
});
test('CSRF checks reject missing, null, foreign and same-site sibling origins and simple requests', async () => {
  for (const headers of [
    { Origin: '' },
    { Origin: 'null' },
    { Origin: 'https://attacker.test' },
    { Origin: base + '.attacker.test' },
    { Origin: 'http://localhost:' + server.address().port },
    { 'X-SPLICE-CSRF': '' },
    { 'Content-Type': 'text/plain' },
    { 'Sec-Fetch-Site': 'cross-site' },
  ])
    assert.equal((await remove(42, headers)).status, 403);
  assert.deepEqual(calls, []);
});
test('CSRF check fails closed when the configured application origin is missing or invalid', async () => {
  for (const url of ['', 'not a URL', 'data:text/plain,invalid']) {
    process.env.baseURL = url;
    assert.equal((await remove()).status, 503);
  }
  assert.deepEqual(calls, []);
});
test('rejects non-positive, fractional, unsafe and persistent IDs without database access', async () => {
  for (const id of [
    '0',
    '-1',
    '1.5',
    '1e2',
    '42abc',
    '9007199254740992',
    encodeURIComponent(records.get(42).persistentID),
  ]) {
    assert.equal((await remove(id)).status, 400, id);
  }
  assert.deepEqual(calls, []);
});
test('numeric public ID resolves the entity primary key; exactly one record and index entry are removed', async () => {
  const response = await remove(42, {}, JSON.stringify({ catalog_type: 'dataset_catalog', ids: [41, 42, 43] }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, deleted: true, id: 42, message: 'Deleted “Exercise 42”.' });
  assert.deepEqual([...records.keys()], [41, 43]);
  assert.deepEqual([...indexed], [41, 43]);
  assert.deepEqual(calls, [
    ['find', { id: 42 }],
    ['membership', 'SLCItem', 42],
    ['remove', 42, 'https://fixture.test/item/42?a=1#part'],
    ['index', 42, true],
  ]);
});
test('missing or already deleted records return 404 without removing anything else', async () => {
  assert.equal((await remove(999)).status, 404);
  assert.equal(records.size, 3);
  assert.equal((await remove()).status, 200);
  assert.equal((await remove()).status, 404);
  assert.deepEqual([...records.keys()], [41, 43]);
});
test('database failure preserves both stores and never performs explicit index cleanup', async () => {
  databaseFailure = true;
  const response = await remove();
  assert.equal(response.status, 500);
  assert.equal((await response.json()).deleted, undefined);
  assert.equal(records.size, 3);
  assert.equal(indexed.size, 3);
  assert.equal(
    calls.some(([kind]) => kind === 'index' || kind === 'hook'),
    false,
  );
});
test('search failure is reported explicitly after successful database removal', async () => {
  searchFailure = true;
  const response = await remove();
  assert.equal(response.status, 502);
  const result = await response.json();
  assert.equal(result.success, false);
  assert.equal(result.deleted, true);
  assert.match(result.message, /deleted from the database.*cleanup could not be confirmed/);
  assert.deepEqual([...records.keys()], [41, 43]);
  assert.equal(indexed.size, 3);
});
test('Meilisearch completion is awaited and failed, canceled or timed-out tasks reject', async () => {
  const service = new MeilisearchService();
  const seen = [];
  let status = 'succeeded',
    failWait = false;
  service.index = {
    deleteDocument: async (id) => {
      seen.push(['delete', id]);
      return { taskUid: 7 };
    },
  };
  service.client = {
    tasks: {
      waitForTask: async (uid, options) => {
        seen.push(['wait', uid, options]);
        if (failWait) throw new Error('Fixture timeout');
        return { status };
      },
    },
  };
  await service.deleteDocument(42, true);
  assert.deepEqual(seen, [
    ['delete', 42],
    ['wait', 7, { timeout: 10000, interval: 100 }],
  ]);
  for (status of ['failed', 'canceled']) await assert.rejects(service.deleteDocument(42, true));
  failWait = true;
  await assert.rejects(service.deleteDocument(42, true), /Fixture timeout/);
  seen.length = 0;
  await service.deleteDocument(42);
  assert.deepEqual(seen, [['delete', 42]], 'other callers keep their existing enqueue-only behavior');
});
