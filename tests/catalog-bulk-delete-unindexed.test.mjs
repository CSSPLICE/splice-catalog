import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { QueryFailedError } from 'typeorm';
import toolsRoutes from '../src/routes/toolsCatalog.ts';
import datasetRoutes from '../src/routes/datasetCatalog.ts';
import { AppDataSource } from '../src/db/data-source.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { slc_tools_catalog } from '../src/db/entities/SLCToolsCatalog.ts';
import { dataset_catalog } from '../src/db/entities/DatasetCatalog.ts';
import { CatalogDeletionConfirmationService } from '../src/services/CatalogDeletionConfirmationService.ts';
import { meilisearchService } from '../src/services/MeilisearchService.ts';

// Real routes, guards, entities and controllers; staged, locking in-memory persistence only.
// Never import app.ts, initialize the application DataSource, or use a real search transport.
const catalogs = [
  {
    path: '/toolcatalog',
    model: slc_tools_catalog,
    noun: 'tool',
    title: 'Fixture tool',
    ack: 'DELETE TOOLS CATALOG',
    key: 'tools',
  },
  {
    path: '/datasetcatalog',
    model: dataset_catalog,
    noun: 'dataset',
    title: 'Fixture dataset',
    ack: 'DELETE DATASET CATALOG',
    key: 'datasets',
  },
];
const original = Object.fromEntries(
  ['transaction', 'getRepository', 'initialize', 'createQueryRunner'].map((key) => [key, AppDataSource[key]]),
);
const searchOriginal = new Map();
const originalBaseURL = process.env.baseURL;
const clone = structuredClone;
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
let server, base, storage, history, historyBefore, slcBefore, events, searchCalls, failure, lockTail;
let onLocked, onBeforeCommit;
const realNow = Date.now;
let now = realNow();
const ttl = 5 * 60 * 1000;
function copyStorage() {
  return new Map([...storage].map(([model, rows]) => [model, clone(rows)]));
}

async function withLock(work) {
  const previous = lockTail;
  const release = deferred();
  lockTail = release.promise;
  await previous;
  try {
    return await work();
  } finally {
    release.resolve();
  }
}

before(async () => {
  const forbidden = () => {
    throw new Error('Real database access is forbidden in these fixtures');
  };
  AppDataSource.initialize = AppDataSource.createQueryRunner = forbidden;
  Date.now = () => now;
  function repository(model, rows, locked) {
    assert.ok(catalogs.some((catalog) => catalog.model === model));
    return {
      async find(options) {
        const ids = locked ? [...rows.keys()].sort((a, b) => a - b) : options.where.id.value;
        assert.deepEqual(options.order, { id: 'ASC' });
        if (locked) assert.equal(options.where, undefined);
        else assert.deepEqual(Object.keys(options.where), ['id']);
        assert.deepEqual(
          ids,
          [...ids].sort((a, b) => a - b),
        );
        assert.equal(new Set(ids).size, ids.length);
        if (locked) assert.deepEqual(options.lock, { mode: 'pessimistic_write' });
        else assert.equal(options.lock, undefined);
        events.push([locked ? 'lock' : 'read', model.name, [...ids]]);
        if (failure === 'load') throw new Error('Private SQL load failure');
        if (failure === 'deadlock' || failure === 'lock-timeout')
          throw new QueryFailedError(
            'Private SQL',
            [],
            Object.assign(new Error('Private lock failure'), {
              code: failure === 'deadlock' ? 'ER_LOCK_DEADLOCK' : 'ER_LOCK_WAIT_TIMEOUT',
            }),
          );
        const items = [...rows.values()]
          .filter((row) => ids.includes(row.id))
          .sort((a, b) => a.id - b.id)
          .map((row) => Object.assign(new model(), clone(row)));
        if (locked) await onLocked?.();
        return items;
      },
      async count() {
        events.push(['count', model.name]);
        if (failure === 'count') throw new Error('Private SQL count failure');
        return rows.size;
      },
      async remove(items) {
        assert.equal(locked, true);
        assert.ok(Array.isArray(items));
        events.push(['remove', model.name, items.map((item) => item.id)]);
        for (const item of items) {
          assert.equal(item.constructor, model);
          rows.delete(item.id);
          if (failure === 'remove') throw new Error('Private SQL removal failure');
          if (failure === 'foreign-key' || failure === 'legacy-foreign-key')
            throw new QueryFailedError(
              'Private SQL',
              [],
              Object.assign(new Error('Private constraint'), {
                code: failure === 'foreign-key' ? 'ER_ROW_IS_REFERENCED_2' : 'ER_ROW_IS_REFERENCED',
              }),
            );
          item.id = undefined;
        }
        return items;
      },
    };
  }
  AppDataSource.getRepository = (model) => repository(model, storage.get(model), false);
  AppDataSource.transaction = async (work) =>
    withLock(async () => {
      events.push(['begin']);
      const staged = new Map([...storage].map(([model, rows]) => [model, clone(rows)]));
      try {
        const result = await work({
          getRepository(model) {
            assert.ok(
              catalogs.some((catalog) => catalog.model === model),
              'only an unindexed catalog may be accessed',
            );
            events.push(['repository', model.name]);
            return repository(model, staged.get(model), true);
          },
        });
        await onBeforeCommit?.();
        if (failure === 'commit') throw new Error('Private SQL commit failure');
        storage = staged;
        events.push(['commit']);
        if (failure === 'uncertain-commit') throw new Error('Connection lost after commit acknowledgement');
        return result;
      } catch (error) {
        events.push(['rollback-or-uncertain']);
        throw error;
      }
    });
  for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(meilisearchService))) {
    if (key === 'constructor' || typeof meilisearchService[key] !== 'function') continue;
    searchOriginal.set(key, meilisearchService[key]);
    meilisearchService[key] = async () => {
      searchCalls.push(key);
      throw new Error('Search access is forbidden for unindexed catalog deletion');
    };
  }
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const role = req.get('x-test-role') || 'anonymous';
    req.oidc = {
      isAuthenticated: () => !['anonymous', 'unauthenticated-admin'].includes(role),
      user: {
        sub: req.get('x-test-sub') === 'missing' ? undefined : (req.get('x-test-sub') ?? 'admin-a'),
        'https://roles': role === 'malformed' ? 'admin' : role === 'unauthenticated-admin' ? ['admin'] : [role],
      },
    };
    next();
  });
  app.use('/toolcatalog', toolsRoutes);
  app.use('/datasetcatalog', datasetRoutes);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  now += ttl + 1;
  storage = new Map([
    [
      slc_tools_catalog,
      new Map([41, 42, 43].map((id) => [id, { id, platform_name: 'Fixture tool', url: 'https://fixture.test/tool' }])),
    ],
    [dataset_catalog, new Map([41, 42, 43].map((id) => [id, { id, title: 'Fixture dataset' }]))],
    [
      slc_item_catalog,
      new Map([41, 42, 43].map((id) => [id, { id, persistentID: `urn:fixture:${id}`, platform_name: 'Fixture tool' }])),
    ],
  ]);
  history = {
    usage: catalogs.map(({ model }) => ({
      itemPersistentID: '42',
      catalogType: model.name,
      itemTitle: 'Historical title',
    })),
    validation: [{ id: 1, itemPersistentID: 'urn:fixture:42' }],
    classifications: [{ id: 1, item_id: 'urn:fixture:42', class_id: 7 }],
    validationJobs: [{ id: 'fixture-job', catalog_type: 'DatasetCatalog' }],
  };
  historyBefore = clone(history);
  slcBefore = clone(storage.get(slc_item_catalog));
  events = [];
  searchCalls = [];
  failure = null;
  lockTail = Promise.resolve();
  onLocked = onBeforeCommit = null;
  process.env.baseURL = base;
});

afterEach(() => {
  assert.deepEqual(searchCalls, [], 'no Meilisearch method may be called');
  assert.deepEqual(
    storage.get(slc_item_catalog),
    slcBefore,
    'SLC records with overlapping IDs/platforms are untouched',
  );
  assert.deepEqual(history, historyBefore, 'usage, validation and classification history are untouched');
});
after(async () => {
  Date.now = realNow;
  Object.assign(AppDataSource, original);
  for (const [key, value] of searchOriginal) meilisearchService[key] = value;
  if (originalBaseURL === undefined) delete process.env.baseURL;
  else process.env.baseURL = originalBaseURL;
  if (server) await new Promise((done) => server.close(done));
});

async function request(catalog, operation, body, headers = {}) {
  const merged = {
    'x-test-role': 'admin',
    Origin: base,
    'Content-Type': 'application/json',
    'X-SPLICE-CSRF': '1',
    ...headers,
  };
  for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
  const response = await fetch(`${base}${catalog.path}/bulk-delete/${operation}`, {
    method: 'POST',
    headers: merged,
    body: JSON.stringify(body),
  });
  // Express rejects scalar JSON before route middleware runs.
  if (body !== null) assert.equal(response.headers.get('cache-control'), 'no-store');
  return { status: response.status, body: await response.json().catch(() => null) };
}
const preview = (catalog, ids = [42], headers) => request(catalog, 'preview', { scope: 'selected', ids }, headers);
const execute = (catalog, plan, acknowledgement, headers) =>
  request(
    catalog,
    'execute',
    { confirmationToken: plan.confirmationToken, ...(acknowledgement !== undefined ? { acknowledgement } : {}) },
    headers,
  );

for (const catalog of catalogs) {
  test(`${catalog.noun} bulk: preview freezes sorted IDs without mutation, then deletes exactly those IDs`, async () => {
    const before = copyStorage();
    const plan = await preview(catalog, [43, '41']);
    assert.equal(plan.status, 200);
    assert.deepEqual(plan.body.ids, [41, 43]);
    assert.equal(plan.body.count, 2);
    assert.equal(plan.body.scope, 'selected');
    assert.equal(plan.body.canExecute, true);
    assert.equal(plan.body.requiredAcknowledgement, null);
    assert.match(plan.body.confirmationToken, /^[\w-]{43}$/);
    assert.equal(Date.parse(plan.body.expiresAt), now + ttl);
    assert.deepEqual(storage, before);
    assert.ok(!events.some(([kind]) => ['begin', 'remove'].includes(kind)));
    const result = await execute(catalog, plan.body);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {
      success: true,
      deleted: true,
      catalog: plan.body.catalog,
      ids: [41, 43],
      count: 2,
    });
    assert.deepEqual([...storage.get(catalog.model).keys()], [42]);
    const other = catalogs.find((entry) => entry !== catalog);
    assert.deepEqual(storage.get(other.model), before.get(other.model));
    assert.deepEqual(events.slice(2), [
      ['begin'],
      ['repository', catalog.model.name],
      ['lock', catalog.model.name, [41, 42, 43]],
      ['remove', catalog.model.name, [41, 43]],
      ['commit'],
    ]);
  });

  test(`${catalog.noun} bulk: invalid selections and unsupported request fields never access persistence`, async () => {
    for (const body of [
      null,
      [],
      {},
      { ids: [42] },
      { scope: 'matching', ids: [42] },
      { scope: 'catalog', ids: [42] },
      { scope: 'selected' },
      { scope: 'selected', ids: [] },
      { scope: 'selected', ids: '42' },
      ...[0, -1, 1.5, '1e2', '42junk', '9007199254740992', null, {}, true].map((id) => ({
        scope: 'selected',
        ids: [id],
      })),
      { scope: 'selected', ids: [42, 42] },
      { scope: 'selected', ids: [42, '042'] },
      { scope: 'selected', ids: [42], repository: 'slc_item_catalog' },
      { scope: 'selected', ids: [42], criteria: {} },
    ])
      assert.equal((await request(catalog, 'preview', body)).status, 400, JSON.stringify(body));
    assert.deepEqual(events, []);
  });

  test(`${catalog.noun} bulk: missing IDs reject the whole selection and never issue a usable token`, async () => {
    const result = await preview(catalog, [42, 999]);
    assert.equal(result.status, 409);
    assert.equal(result.body.confirmationToken, undefined);
    assert.equal(storage.get(catalog.model).size, 3);
  });

  test(`${catalog.noun} bulk: entire catalog requires the exact typed acknowledgement`, async () => {
    const plan = (await preview(catalog, [43, 41, 42])).body;
    assert.equal(plan.requiredAcknowledgement, catalog.ack);
    for (const acknowledgement of [undefined, '', catalog.ack.toLowerCase(), 'DELETE SLC ITEM CATALOG', 42]) {
      assert.equal((await execute(catalog, plan, acknowledgement)).status, 400);
      assert.equal(storage.get(catalog.model).size, 3);
    }
    assert.ok(!events.some(([kind]) => kind === 'begin'));
    assert.equal((await execute(catalog, plan, catalog.ack)).status, 200);
    assert.equal(storage.get(catalog.model).size, 0);
  });

  test(`${catalog.noun} bulk: partial selection becoming the full catalog requires a new preview`, async () => {
    const plan = (await preview(catalog, [41, 42])).body;
    storage.get(catalog.model).delete(43);
    assert.equal((await execute(catalog, plan, catalog.ack)).status, 409);
    assert.deepEqual([...storage.get(catalog.model).keys()], [41, 42]);
    const next = (await preview(catalog, [41, 42])).body;
    assert.equal(next.requiredAcknowledgement, catalog.ack);
    assert.equal((await execute(catalog, next, catalog.ack)).status, 200);
  });

  test(`${catalog.noun} bulk: records inserted after an entire-catalog preview are never included`, async () => {
    const plan = (await preview(catalog, [41, 42, 43])).body;
    storage.get(catalog.model).set(44, { id: 44, title: 'New record', platform_name: 'New tool' });
    assert.equal((await execute(catalog, plan)).status, 400, 'the original acknowledgement safeguard remains');
    const result = await execute(catalog, plan, catalog.ack);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.ids, [41, 42, 43]);
    assert.deepEqual([...storage.get(catalog.model).keys()], [44]);
  });

  test(`${catalog.noun} bulk: metadata modification or missing records invalidates all confirmed rows`, async () => {
    for (const mutate of [
      () => {
        storage.get(catalog.model).get(42).description = 'Concurrent edit';
      },
      () => storage.get(catalog.model).delete(42),
    ]) {
      storage.get(catalog.model).set(42, { id: 42, title: 'Original', platform_name: 'Original' });
      const plan = (await preview(catalog, [41, 42])).body;
      mutate();
      const before = copyStorage();
      assert.equal((await execute(catalog, plan)).status, 409);
      assert.deepEqual(storage, before);
      assert.equal((await execute(catalog, plan)).status, 409, 'failed execution still consumes the token');
    }
  });

  test(`${catalog.noun} bulk: legacy TEXT metadata is fingerprinted without lossy SLC normalization`, async () => {
    storage.get(catalog.model).get(42).keywords = 'one,two';
    const plan = (await preview(catalog)).body;
    storage.get(catalog.model).get(42).keywords = ['one', 'two'];
    assert.equal((await execute(catalog, plan)).status, 409);
    assert.equal(storage.get(catalog.model).has(42), true);
  });

  test(`${catalog.noun} bulk: forged, missing, expired and replayed tokens fail closed`, async () => {
    for (const token of [undefined, null, '', 'bad', 'x'.repeat(43)]) {
      assert.equal((await request(catalog, 'execute', { confirmationToken: token })).status, 409);
    }
    const expired = (await preview(catalog)).body;
    now += ttl;
    assert.equal((await execute(catalog, expired)).status, 409);
    const plan = (await preview(catalog)).body;
    assert.equal((await execute(catalog, plan)).status, 200);
    assert.equal((await execute(catalog, plan)).status, 409);
    assert.equal(events.filter(([kind]) => kind === 'remove').length, 1);
  });

  test(`${catalog.noun} bulk: cross-owner and cross-catalog attempts cannot consume or execute a token`, async () => {
    const plan = (await preview(catalog)).body;
    assert.equal((await execute(catalog, plan, undefined, { 'x-test-sub': 'other-admin' })).status, 403);
    assert.equal(
      (
        await execute(
          catalogs.find((entry) => entry !== catalog),
          plan,
        )
      ).status,
      403,
    );
    assert.ok(!events.some(([kind]) => kind === 'begin'));
    assert.equal((await execute(catalog, plan)).status, 200);
  });

  test(`${catalog.noun} bulk: execute cannot replace frozen IDs or select another repository`, async () => {
    const plan = (await preview(catalog)).body;
    for (const extra of [
      { ids: [41, 42, 43] },
      { catalog: 'datasets' },
      { repository: 'slc_item_catalog' },
      { scope: 'catalog' },
      { recoveryToken: 'x'.repeat(43) },
    ]) {
      assert.equal(
        (await request(catalog, 'execute', { confirmationToken: plan.confirmationToken, ...extra })).status,
        400,
      );
    }
    assert.equal((await execute(catalog, plan)).status, 200);
  });

  test(`${catalog.noun} bulk: concurrent execution consumes a token only once before database work`, async () => {
    const plan = (await preview(catalog)).body;
    const responses = await Promise.all([execute(catalog, plan), execute(catalog, plan)]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
    assert.equal(events.filter(([kind]) => kind === 'begin').length, 1);
  });

  for (const stage of ['load', 'remove', 'commit', 'foreign-key', 'legacy-foreign-key', 'deadlock', 'lock-timeout']) {
    test(`${catalog.noun} bulk: ${stage} failure rolls back the complete selection and consumes the token`, async () => {
      const plan = (await preview(catalog, [41, 42])).body;
      const before = copyStorage();
      failure = stage;
      const result = await execute(catalog, plan);
      assert.equal(
        result.status,
        stage.includes('foreign-key') || ['deadlock', 'lock-timeout'].includes(stage) ? 409 : 500,
      );
      assert.equal(result.body.success, false);
      assert.equal(result.body.deleted, undefined);
      assert.doesNotMatch(result.body.message, /Private|SQL/);
      assert.deepEqual(storage, before);
      failure = null;
      assert.equal((await execute(catalog, plan)).status, 409);
      assert.equal(events.filter(([kind]) => kind === 'begin').length, 1);
    });
  }

  test(`${catalog.noun} bulk: an uncertain commit is not retried or reported as successful`, async () => {
    const plan = (await preview(catalog, [41, 42])).body;
    failure = 'uncertain-commit';
    const result = await execute(catalog, plan);
    assert.equal(result.status, 500);
    assert.match(result.body.message, /could not be confirmed.*not be retried automatically/);
    assert.deepEqual([...storage.get(catalog.model).keys()], [43]);
    assert.equal((await execute(catalog, plan)).status, 409);
    assert.equal(events.filter(([kind]) => kind === 'remove').length, 1);
  });

  test(`${catalog.noun} bulk: response waits for commit and expiry while waiting for locks fails closed`, async () => {
    const plan = (await preview(catalog)).body;
    const ready = deferred(),
      release = deferred();
    onBeforeCommit = async () => {
      ready.resolve();
      await release.promise;
    };
    let settled = false;
    const pending = execute(catalog, plan).then((result) => {
      settled = true;
      return result;
    });
    await ready.promise;
    try {
      assert.equal(settled, false);
      assert.equal(storage.get(catalog.model).has(42), true);
    } finally {
      release.resolve();
    }
    assert.equal((await pending).status, 200);
    onBeforeCommit = null;
    const next = (await preview(catalog, [41])).body;
    onLocked = () => {
      now += ttl;
    };
    assert.equal((await execute(catalog, next)).status, 409);
    assert.equal(storage.get(catalog.model).has(41), true);
  });

  test(`${catalog.noun} bulk: authorization, stable subjects and mutation guards protect both operations`, async () => {
    for (const operation of ['preview', 'execute']) {
      const body = operation === 'preview' ? { scope: 'selected', ids: [42] } : { confirmationToken: 'x'.repeat(43) };
      for (const [headers, status] of [
        [{ 'x-test-role': 'anonymous' }, 401],
        [{ 'x-test-role': 'contributor' }, 403],
        [{ 'x-test-role': 'malformed' }, 403],
        [{ 'x-test-role': 'unauthenticated-admin' }, 401],
        [{ 'x-test-sub': 'missing' }, 403],
        [{ 'x-test-sub': ' '.repeat(2) }, 403],
        [{ 'x-test-sub': 'a'.repeat(256) }, 403],
        [{ Origin: null }, 403],
        [{ Origin: 'null' }, 403],
        [{ Origin: 'https://attacker.test' }, 403],
        [{ 'X-SPLICE-CSRF': null }, 403],
        [{ 'Content-Type': 'text/plain' }, 403],
        [{ 'Sec-Fetch-Site': 'cross-site' }, 403],
      ])
        assert.equal((await request(catalog, operation, body, headers)).status, status);
      process.env.baseURL = 'invalid';
      assert.equal((await request(catalog, operation, body)).status, 503);
      process.env.baseURL = base;
    }
    assert.deepEqual(events, []);
  });
}

test('selection and token storage limits are shared across Tools/Datasets and expired slots are reclaimed', async () => {
  const service = new CatalogDeletionConfirmationService();
  const input = { scope: 'selected', ids: [42] };
  for (let i = 0; i < 5; i++) await service.preview(i % 2 ? 'tools' : 'datasets', 'same-admin', input);
  await assert.rejects(service.preview('tools', 'same-admin', input), { status: 503 });
  const capacity = new CatalogDeletionConfirmationService();
  const tokens = new Set();
  for (let i = 0; i < 100; i++)
    tokens.add((await capacity.preview(i % 2 ? 'tools' : 'datasets', `admin-${i}`, input)).confirmationToken);
  assert.equal(tokens.size, 100);
  await assert.rejects(capacity.preview('tools', 'extra-admin', input), { status: 503 });
  now += ttl;
  await capacity.preview('datasets', 'extra-admin', input);
  const freshProcess = new CatalogDeletionConfirmationService();
  await assert.rejects(freshProcess.execute('tools', 'admin-0', { confirmationToken: [...tokens][0] }), {
    status: 409,
  });
});

test('5000-record selection and 10000-record storage budgets are enforced without truncation', async () => {
  const service = new CatalogDeletionConfirmationService();
  const catalog = catalogs[0];
  storage.set(
    catalog.model,
    new Map(Array.from({ length: 5001 }, (_, i) => [i + 1, { id: i + 1, platform_name: `Tool ${i}` }])),
  );
  const ids = Array.from({ length: 5000 }, (_, i) => i + 1);
  await assert.rejects(service.preview('tools', 'admin', { scope: 'selected', ids: [...ids, 5001] }), { status: 413 });
  assert.deepEqual(events, []);
  assert.equal((await service.preview('tools', 'admin', { scope: 'selected', ids })).count, 5000);
  await service.preview('tools', 'admin', { scope: 'selected', ids });
  await assert.rejects(service.preview('datasets', 'another-admin', { scope: 'selected', ids: [42] }), { status: 503 });
  assert.equal(storage.get(catalog.model).size, 5001);
});
