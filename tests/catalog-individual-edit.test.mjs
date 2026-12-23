import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { once } from 'node:events';
import express from 'express';
import catalogRoutes from '../src/routes/catalog.ts';
import { AppDataSource } from '../src/db/data-source.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { meilisearchService } from '../src/services/MeilisearchService.ts';
import { bundleRelationships } from '../src/services/BundleRelationshipService.ts';

// Real Express routes, validation and MeilisearchService; all persistence and
// search transport are in memory. No app.ts, DB connection, or real index is used.
const original = {
  transaction: AppDataSource.transaction,
  relationshipTransaction: bundleRelationships.transaction,
  relationshipCleanup: bundleRelationships.removeIncoming,
  repository: AppDataSource.getRepository,
  initialize: AppDataSource.initialize,
  queryRunner: AppDataSource.createQueryRunner,
  index: meilisearchService.index,
  client: meilisearchService.client,
  baseURL: process.env.baseURL,
};
let server, base, records, indexed, tasks, events, saves, dbFailure, searchFailure;
let lockTail, inTransaction, onSave, onWait, onRead, onRemove, onRemoveRequested, onTransactionRequested;
let onRemoveCommitted;

const clone = (value) => structuredClone(value);
const entity = (value) => (value ? Object.assign(new slc_item_catalog(), clone(value)) : null);
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const fixture = (id) => ({
  id,
  persistentID: `https://fixture.test/item/${id}?a=1#part`,
  catalog_type: 'SLCItem',
  title: `Exercise ${id}`,
  platform_name: 'Original platform',
  description: 'Original description',
  iframe_url: 'https://fixture.test/exercise',
  license: 'CC BY 4.0',
  author: ['Original author'],
  institution: ['Original institution'],
  keywords: ['Original keyword'],
  features: ['Original feature'],
  natural_language: ['English'],
  programming_language: ['Java'],
  protocol: ['SPLICE'],
  protocol_url: ['https://fixture.test/protocol'],
});

async function withDatabaseLock(callback) {
  const previous = lockTail;
  const next = deferred();
  lockTail = next.promise;
  await previous;
  try {
    return await callback();
  } finally {
    next.resolve();
  }
}

before(async () => {
  AppDataSource.initialize = async () => {
    throw new Error('Real database access is forbidden');
  };
  AppDataSource.createQueryRunner = () => {
    throw new Error('Real database access is forbidden');
  };
  AppDataSource.transaction = async (callback) => {
    onTransactionRequested?.();
    return withDatabaseLock(async () => {
      inTransaction = true;
      events.push('db:begin');
      const staged = new Map([...records].map(([id, row]) => [id, clone(row)]));
      const repo = {
        async findOne(options) {
          assert.deepEqual(options.lock, { mode: 'pessimistic_write' });
          assert.deepEqual(Object.keys(options.where), ['id']);
          events.push('db:lock');
          if (dbFailure === 'load') throw new Error('Fixture load failure');
          return entity(staged.get(options.where.id));
        },
        async save(item, options) {
          assert.equal(item.constructor, slc_item_catalog);
          assert.deepEqual(options, { listeners: false }, 'never index before commit');
          const existing = staged.get(item.id);
          assert.ok(existing, 'an update must never insert');
          assert.equal(item.persistentID, existing.persistentID);
          assert.equal(item.catalog_type, existing.catalog_type);
          events.push('db:save');
          saves.push(clone({ ...item }));
          await onSave?.();
          if (dbFailure === 'save') throw new Error('Fixture save failure containing private SQL');
          staged.set(item.id, clone({ ...item }));
          return item;
        },
        async remove(item, options) {
          assert.deepEqual(options, { listeners: false });
          events.push('db:delete');
          await onRemove?.();
          staged.delete(item.id);
        },
      };
      try {
        const result = await callback({
          getRepository(model) {
            assert.equal(model, slc_item_catalog, 'the body cannot select another repository');
            return repo;
          },
        });
        if (dbFailure === 'commit') throw new Error('Fixture commit failure');
        records = staged;
        events.push('db:commit');
        return result;
      } catch (error) {
        events.push('db:rollback');
        throw error;
      } finally {
        inTransaction = false;
      }
    });
  };
  bundleRelationships.transaction = async (work) => {
    onRemoveRequested?.();
    const result = await AppDataSource.transaction(work);
    onRemoveCommitted?.();
    return result;
  };
  bundleRelationships.removeIncoming = async (_manager, catalog) => {
    assert.equal(inTransaction, true);
    assert.equal(catalog, 'SLCItem');
  };
  AppDataSource.getRepository = (model) => {
    assert.equal(model, slc_item_catalog);
    return {
      async findOneBy(where) {
        assert.deepEqual(Object.keys(where), ['id']);
        events.push('db:read');
        await onRead?.();
        if (dbFailure === 'reread') throw new Error('Fixture post-commit read failure');
        return entity(records.get(where.id));
      },
    };
  };
  meilisearchService.index = {
    async addDocuments(rows, options) {
      assert.equal(inTransaction, false, 'index submission must follow commit');
      assert.deepEqual(options, { primaryKey: 'id' });
      events.push('search:submit');
      if (searchFailure === 'submit') throw new Error('Fixture submission failure');
      const taskUid = tasks.length + 1;
      tasks.push({ taskUid, type: 'index', rows: rows.map((row) => clone({ ...row })) });
      return { taskUid, status: 'enqueued' };
    },
    async deleteDocument(id) {
      const taskUid = tasks.length + 1;
      tasks.push({ taskUid, type: 'delete', id });
      events.push('search:delete');
      return { taskUid, status: 'enqueued' };
    },
  };
  meilisearchService.client = {
    tasks: {
      async waitForTask(uid, options) {
        assert.equal(inTransaction, false);
        assert.deepEqual(options, { timeout: 10000, interval: 100 });
        const task = tasks.find((entry) => entry.taskUid === uid);
        assert.ok(task);
        events.push(`search:wait:${task.type}`);
        await onWait?.(task);
        if (searchFailure === 'timeout') throw new Error('Fixture timeout with private transport details');
        const status = searchFailure || 'succeeded';
        if (status === 'succeeded') {
          if (task.type === 'index') task.rows.forEach((row) => indexed.set(row.id, clone(row)));
          else indexed.delete(task.id);
        }
        return { status };
      },
    },
  };
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => {
    if (req.get('x-test-auth') !== 'absent') {
      const authenticated = req.get('x-test-auth') !== 'false';
      const claims = req.get('x-test-claims');
      req.oidc = {
        isAuthenticated: () => authenticated,
        user: authenticated ? { 'https://roles': claims ? JSON.parse(claims) : undefined } : undefined,
      };
    }
    next();
  });
  app.use('/catalog', catalogRoutes);
  app.use((error, req, res, next) =>
    res.status(error.status || 500).json({ success: false, message: 'Invalid JSON.' }),
  );
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  records = new Map([41, 42, 43].map((id) => [id, fixture(id)]));
  indexed = new Map([...records].map(([id, row]) => [id, clone(row)]));
  tasks = [];
  events = [];
  saves = [];
  dbFailure = searchFailure = null;
  lockTail = Promise.resolve();
  inTransaction = false;
  onSave = onWait = onRead = onRemove = onRemoveRequested = onRemoveCommitted = onTransactionRequested = undefined;
  process.env.baseURL = base;
});

after(async () => {
  AppDataSource.transaction = original.transaction;
  bundleRelationships.transaction = original.relationshipTransaction;
  bundleRelationships.removeIncoming = original.relationshipCleanup;
  AppDataSource.getRepository = original.repository;
  AppDataSource.initialize = original.initialize;
  AppDataSource.createQueryRunner = original.queryRunner;
  meilisearchService.index = original.index;
  meilisearchService.client = original.client;
  if (original.baseURL === undefined) delete process.env.baseURL;
  else process.env.baseURL = original.baseURL;
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

function post(body = {}, { id = 42, headers = {}, raw, deletion = false } = {}) {
  return fetch(`${base}/catalog/${deletion ? id : `item/${id}/update`}`, {
    method: 'POST',
    headers: {
      'x-test-claims': JSON.stringify(['admin']),
      Origin: base,
      'Content-Type': 'application/json',
      'X-SPLICE-CSRF': '1',
      ...headers,
    },
    body: raw ?? JSON.stringify(body),
  });
}

test('guests, non-admins and malformed role claims cannot reach persistence', async () => {
  const headers = [
    { 'x-test-auth': 'false' },
    { 'x-test-auth': 'absent' },
    ...[null, 'admin', 'not-an-admin', ['administrator'], ['contributor'], [], {}, 1, true].map((claim) => ({
      'x-test-claims': JSON.stringify(claim),
    })),
  ];
  for (const [index, value] of headers.entries()) {
    assert.equal((await post({ title: 'Forbidden' }, { headers: value })).status, index < 2 ? 401 : 403);
  }
  assert.deepEqual(events, []);
});

test('CSRF requires the exact configured origin, custom header and JSON', async () => {
  for (const headers of [
    { Origin: '' },
    { Origin: 'null' },
    { Origin: 'https://attacker.test' },
    { Origin: base + '.attacker.test' },
    { Origin: `http://localhost:${server.address().port}` },
    { 'X-SPLICE-CSRF': '' },
    { 'X-SPLICE-CSRF': 'true' },
    { 'Content-Type': 'text/plain' },
    { 'Content-Type': 'application/x-www-form-urlencoded' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { Origin: 'https://attacker.test', 'X-Forwarded-Host': 'attacker.test', 'X-Forwarded-Proto': 'https' },
  ])
    assert.equal((await post({ title: 'Forbidden' }, { headers })).status, 403);
  assert.deepEqual(events, []);
});

test('missing or invalid configured origin fails closed', async () => {
  for (const origin of ['', 'not a URL', 'data:text/plain,invalid']) {
    process.env.baseURL = origin;
    assert.equal((await post({ title: 'Forbidden' })).status, 503);
  }
  assert.deepEqual(events, []);
});

test('malformed, unsafe and persistent identifiers do not reach the database', async () => {
  for (const id of [
    '0',
    '-1',
    '1.5',
    '1e2',
    '42abc',
    'NaN',
    '9007199254740992',
    encodeURIComponent(fixture(42).persistentID),
  ]) {
    assert.equal((await post({}, { id })).status, 400, id);
  }
  assert.equal((await post({}, { id: '' })).status, 404);
  assert.deepEqual(events, []);
});

test('missing records return 404 without inserting or indexing anything', async () => {
  const response = await post({ title: 'Missing' }, { id: 999 });
  assert.equal(response.status, 404);
  assert.equal(records.size, 3);
  assert.deepEqual(saves, []);
  assert.deepEqual(tasks, []);
});

test('identifiers, relations, unknown fields and assignment paths are rejected before loading a row', async () => {
  for (const field of [
    'id',
    'persistentID',
    'catalog_type',
    'item',
    'classifications',
    'validationResults',
    'usageEvents',
    'unexpected',
    '__proto__',
    'constructor',
    'title.constructor',
    'author.0',
  ]) {
    const response = await post({ [field]: 'forbidden' });
    assert.equal(response.status, 400, field);
    assert.ok((await response.json()).errors._form);
  }
  assert.deepEqual(events, []);
  assert.equal({}.forbidden, undefined);
});

test('invalid JSON and non-object bodies are rejected', async () => {
  for (const raw of ['{', 'null', '[]', '"title"', '42']) {
    assert.equal((await post({}, { raw })).status, 400, raw);
  }
  assert.deepEqual(events, []);
});

test('changed scalar fields require actual strings', async () => {
  for (const [field, value] of [
    ['title', 42],
    ['platform_name', {}],
    ['description', []],
    ['iframe_url', false],
    ['license', 9],
    ['title', null],
  ]) {
    const response = await post({ [field]: value });
    assert.equal(response.status, 422, field);
    assert.ok((await response.json()).errors[field]);
  }
  assert.deepEqual(saves, []);
  assert.deepEqual(tasks, []);
});

test('changed required metadata cannot be cleared or whitespace-only', async () => {
  for (const [field, value] of [
    ['title', '  '],
    ['platform_name', '\t'],
    ['iframe_url', '\n'],
    ['author', []],
    ['institution', []],
    ['keywords', []],
    ['features', []],
    ['natural_language', []],
    ['author', [' ']],
    ['features', null],
  ]) {
    const response = await post({ [field]: value });
    assert.equal(response.status, 422, field);
    assert.ok((await response.json()).errors[field]);
  }
  assert.deepEqual(saves, []);
});

test('lists reject scalars, nested/non-text values, commas and excessive sizes', async () => {
  for (const value of [
    'one,two',
    42,
    {},
    [null],
    [[]],
    [{}],
    [false],
    ['one,two'],
    ['x'.repeat(256)],
    Array(101).fill('x'),
    Array(100).fill('😀'.repeat(255)),
  ]) {
    const response = await post({ keywords: value });
    assert.equal(response.status, 422);
    assert.ok((await response.json()).errors.keywords);
  }
  assert.equal((await post({ protocol_url: ['https://fixture.test/a,b'] })).status, 422);
  assert.deepEqual(saves, []);
});

test('text lengths match varchar/text storage and normalization happens before persistence', async () => {
  for (const payload of [
    { title: 'x'.repeat(256) },
    { platform_name: 'x'.repeat(256) },
    { iframe_url: 'https://fixture.test/' + 'x'.repeat(256) },
    { license: 'x'.repeat(256) },
    { description: 'x'.repeat(16384) },
  ])
    assert.equal((await post(payload)).status, 422);
  const response = await post({ title: ' ' + '😀'.repeat(255) + ' ', description: '😀'.repeat(16383) });
  assert.equal(response.status, 200);
  assert.equal(records.get(42).title, '😀'.repeat(255));
});

test('URL properties only accept absolute HTTP/HTTPS URLs without credentials; no reachability fetch occurs', async () => {
  for (const value of [
    'javascript:alert(1)',
    'data:text/html,hello',
    'ftp://fixture.test/x',
    '//fixture.test/x',
    '/relative',
    'https://user:password@fixture.test/x',
    'not a URL',
  ]) {
    for (const field of ['iframe_url', 'protocol_url']) {
      const response = await post({ [field]: field === 'protocol_url' ? [value] : value });
      assert.equal(response.status, 422, `${field}: ${value}`);
      assert.ok((await response.json()).errors[field]);
    }
  }
  assert.equal((await post({ license: 'javascript:alert(1)' })).status, 422);
  // Reserved .invalid domain succeeds: validation must not make a HEAD request.
  assert.equal(
    (await post({ iframe_url: 'http://does-not-exist.invalid/x', protocol_url: ['https://does-not-exist.invalid/p'] }))
      .status,
    200,
  );
});

test('a valid update persists only the selected metadata, commits, then confirms the complete index document', async () => {
  const before = clone([...records]);
  const payload = {
    title: ' New title ',
    platform_name: ' New platform ',
    description: ' New description\nSecond line ',
    iframe_url: ' https://fixture.test/new ',
    license: ' MIT ',
    author: [' New author '],
    institution: [' New institution '],
    keywords: [' New keyword '],
    features: [' New feature '],
    natural_language: [' French '],
    programming_language: [' Python '],
    protocol: [' LTI '],
    protocol_url: [' https://fixture.test/new-protocol '],
  };
  const response = await post(payload, { headers: { 'x-test-claims': '["contributor","admin"]' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    success: true,
    saved: true,
    id: 42,
    searchSynced: true,
    message: 'Changes saved and search synchronized.',
  });
  const expected = {
    ...fixture(42),
    ...Object.fromEntries(
      Object.entries(payload).map(([key, value]) => [
        key,
        Array.isArray(value) ? value.map((entry) => entry.trim()) : value.trim(),
      ]),
    ),
  };
  assert.deepEqual(records.get(42), expected);
  assert.deepEqual(indexed.get(42), expected);
  assert.deepEqual(records.get(41), before[0][1]);
  assert.deepEqual(records.get(43), before[2][1]);
  assert.deepEqual(events, [
    'db:begin',
    'db:lock',
    'db:save',
    'db:commit',
    'db:read',
    'search:submit',
    'search:wait:index',
    'db:read',
  ]);
  assert.equal(saves.length, 1);
});

test('optional fields clear explicitly; omitted metadata and identifiers remain intact', async () => {
  assert.equal(
    (await post({ description: null, license: '', programming_language: null, protocol: [], protocol_url: null }))
      .status,
    200,
  );
  assert.deepEqual(records.get(42), {
    ...fixture(42),
    description: '',
    license: '',
    programming_language: [],
    protocol: [],
    protocol_url: [],
  });
});

test('unchanged incomplete legacy fields do not prevent an unrelated correction', async () => {
  const legacy = {
    ...fixture(42),
    title: null,
    platform_name: '',
    iframe_url: 'legacy invalid URL',
    author: null,
    institution: [],
    features: [],
    natural_language: null,
  };
  records.set(42, legacy);
  const { id, persistentID, catalog_type, ...metadata } = legacy;
  assert.equal((await post({ ...metadata, description: 'Corrected description' })).status, 200);
  assert.deepEqual(records.get(42), { ...legacy, description: 'Corrected description' });
  assert.equal((await post({ title: 'Corrected title' })).status, 200);
  assert.equal(records.get(42).title, 'Corrected title');
});

test('an unchanged form or empty-object retry does not call save or trigger entity hooks', async () => {
  assert.equal((await post({ title: fixture(42).title })).status, 200);
  assert.equal((await post({})).status, 200);
  assert.deepEqual(saves, []);
  assert.equal(tasks.filter((task) => task.type === 'index').length, 2);
});

test('database load/save/commit failures never report success or submit indexing', async () => {
  for (const failure of ['load', 'save', 'commit']) {
    dbFailure = failure;
    const before = clone([...records]);
    const response = await post({ title: 'Must not persist' });
    assert.equal(response.status, 500, failure);
    const result = await response.json();
    assert.equal(result.success, false);
    assert.equal(result.saved, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private SQL|Fixture/);
    assert.deepEqual([...records], before);
    assert.deepEqual(tasks, []);
  }
});

test('post-commit reload failure reports database success and unconfirmed search', async () => {
  dbFailure = 'reread';
  const response = await post({ title: 'Saved title' });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).saved, true);
  assert.equal(records.get(42).title, 'Saved title');
  assert.deepEqual(tasks, []);
});

test('index submission, task failure/cancellation and timeout preserve the DB save and report partial success', async () => {
  for (const failure of ['submit', 'failed', 'canceled', 'processing', 'timeout']) {
    searchFailure = failure;
    const response = await post({ title: `Saved despite ${failure}` });
    assert.equal(response.status, 502, failure);
    const result = await response.json();
    assert.equal(result.success, false);
    assert.equal(result.saved, true);
    assert.equal(result.searchSynced, false);
    assert.equal(result.retryable, true);
    assert.match(result.message, /database changes were saved.*could not be confirmed/i);
    assert.doesNotMatch(JSON.stringify(result), /private transport|Fixture/);
    assert.equal(records.get(42).title, `Saved despite ${failure}`);
    assert.equal(indexed.get(42).title, fixture(42).title);
  }
});

test('empty-object retry indexes current persisted data without replaying the failed form payload', async () => {
  searchFailure = 'timeout';
  assert.equal((await post({ title: 'First saved title' })).status, 502);
  const saveCount = saves.length;
  records.set(42, { ...records.get(42), title: 'Newer edit by another administrator' });
  searchFailure = null;
  const response = await post({});
  assert.equal(response.status, 200);
  assert.equal((await response.json()).searchSynced, true);
  assert.equal(saves.length, saveCount);
  assert.equal(indexed.get(42).title, 'Newer edit by another administrator');
});

test('success is not returned until the search task completes, and waiting holds no DB lock', async () => {
  const entered = deferred(),
    release = deferred();
  onWait = async () => {
    entered.resolve();
    await release.promise;
  };
  let finished = false;
  const request = post({ title: 'Wait for confirmation' }).then((response) => {
    finished = true;
    return response;
  });
  await entered.promise;
  assert.equal(finished, false);
  assert.equal(inTransaction, false);
  assert.equal(records.get(42).title, 'Wait for confirmation');
  assert.equal(indexed.get(42).title, fixture(42).title);
  release.resolve();
  assert.equal((await request).status, 200);
});

test('a concurrent deletion that owns the row first makes the waiting update return 404 without save', async () => {
  const deleting = deferred(),
    releaseDelete = deferred(),
    updateWaiting = deferred();
  onRemove = async () => {
    deleting.resolve();
    await releaseDelete.promise;
  };
  const deletion = post({}, { deletion: true });
  await deleting.promise;
  onTransactionRequested = () => updateWaiting.resolve();
  const update = post({ title: 'Must not recreate' });
  await updateWaiting.promise;
  releaseDelete.resolve();
  assert.equal((await deletion).status, 200);
  assert.equal((await update).status, 404);
  assert.equal(records.has(42), false);
  assert.equal(indexed.has(42), false);
  assert.deepEqual(saves, []);
  assert.equal(
    tasks.some((task) => task.type === 'index'),
    false,
  );
});

test('a concurrent delete waits for an updating row lock, then post-commit synchronization cannot recreate it', async () => {
  const saving = deferred(),
    releaseSave = deferred(),
    deleteWaiting = deferred(),
    deleted = deferred();
  onSave = async () => {
    saving.resolve();
    await releaseSave.promise;
  };
  onRemoveRequested = () => deleteWaiting.resolve();
  onRemoveCommitted = () => {
    deleted.resolve();
  };
  const update = post({ title: 'Saved before deletion' });
  await saving.promise;
  const deletion = post({}, { deletion: true });
  await deleteWaiting.promise;
  assert.equal(records.get(42).title, fixture(42).title, 'uncommitted changes are not visible');
  assert.equal(events.includes('db:delete'), false, 'delete waits for transaction lock');
  onRead = async () => {
    if (events.includes('db:commit')) await deleted.promise;
  };
  releaseSave.resolve();
  assert.equal((await deletion).status, 200);
  const response = await update;
  assert.equal(response.status, 409);
  assert.equal((await response.json()).deleted, true);
  assert.equal(records.has(42), false);
  assert.equal(indexed.has(42), false);
});

test('deletion during an indexing task is rechecked and any late search document is removed', async () => {
  onWait = async (task) => {
    if (task.type === 'index') assert.equal((await post({}, { deletion: true })).status, 200);
  };
  const response = await post({ title: 'Deleted while indexing' });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).searchSynced, true);
  assert.equal(records.has(42), false);
  assert.equal(indexed.has(42), false);
});

test('a newer concurrent edit is reindexed from MySQL, never overwritten with the earlier request', async () => {
  onWait = async (task) => {
    if (task.type === 'index' && tasks.filter((entry) => entry.type === 'index').length === 1) {
      records.set(42, { ...records.get(42), title: 'Newer concurrent edit' });
    }
  };
  assert.equal((await post({ title: 'Earlier request' })).status, 200);
  assert.equal(indexed.get(42).title, 'Newer concurrent edit');
  assert.equal(records.get(42).title, 'Newer concurrent edit');
  assert.equal(tasks.filter((task) => task.type === 'index').length, 2);
  assert.equal(saves.length, 1);
});

test('continual concurrent edits produce bounded partial-success feedback rather than a false synchronization claim', async () => {
  onWait = async (task) => {
    if (task.type === 'index') records.set(42, { ...records.get(42), title: `Concurrent edit ${tasks.length}` });
  };
  const response = await post({ title: 'Earlier request' });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).searchSynced, false);
  assert.equal(tasks.length, 2);
});

test('other indexing callers retain enqueue-only behavior', async () => {
  const result = await meilisearchService.indexCatalogItems([fixture(42)]);
  assert.equal(result.status, 'enqueued');
  assert.deepEqual(events, ['search:submit']);
});
