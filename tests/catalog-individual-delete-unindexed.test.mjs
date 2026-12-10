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
import { meilisearchService } from '../src/services/MeilisearchService.ts';

// Real routes, guards, entities and controllers; staged, locking in-memory persistence only.
// Never import app.ts, initialize the application DataSource, or use a real search transport.
const catalogs = [
  { path: '/toolcatalog', model: slc_tools_catalog, noun: 'tool', title: 'Fixture tool' },
  { path: '/datasetcatalog', model: dataset_catalog, noun: 'dataset', title: 'Fixture dataset' },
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
  AppDataSource.getRepository = AppDataSource.initialize = AppDataSource.createQueryRunner = forbidden;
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
            return {
              async findOne(options) {
                assert.deepEqual(options.lock, { mode: 'pessimistic_write' });
                assert.deepEqual(Object.keys(options.where), ['id']);
                assert.ok(Number.isSafeInteger(options.where.id) && options.where.id > 0);
                events.push(['lock', model.name, options.where.id]);
                if (failure === 'load') throw new Error('Private SQL load failure');
                const row = staged.get(model).get(options.where.id);
                await onLocked?.();
                return row ? Object.assign(new model(), clone(row)) : null;
              },
              async remove(item) {
                assert.equal(item.constructor, model);
                assert.deepEqual({ ...item }, { ...new model(), ...staged.get(model).get(item.id) });
                events.push(['remove', model.name, item.id]);
                staged.get(model).delete(item.id);
                if (failure === 'remove') throw new Error('Private SQL removal failure');
                if (failure === 'foreign-key' || failure === 'legacy-foreign-key') {
                  throw new QueryFailedError(
                    'Private SQL',
                    [],
                    Object.assign(new Error('Private constraint'), {
                      code: failure === 'foreign-key' ? 'ER_ROW_IS_REFERENCED_2' : 'ER_ROW_IS_REFERENCED',
                    }),
                  );
                }
                // TypeORM remove may clear the entity primary key. The response must retain the requested ID.
                item.id = undefined;
                return item;
              },
            };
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
      user: { 'https://roles': role === 'malformed' ? 'admin' : role === 'unauthenticated-admin' ? ['admin'] : [role] },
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
  Object.assign(AppDataSource, original);
  for (const [key, value] of searchOriginal) meilisearchService[key] = value;
  if (originalBaseURL === undefined) delete process.env.baseURL;
  else process.env.baseURL = originalBaseURL;
  if (server) await new Promise((done) => server.close(done));
});

function remove(catalog, id = 42, headers = {}, body = '{}', method = 'POST') {
  return fetch(`${base}${catalog.path}/${id}`, {
    method,
    headers: {
      'x-test-role': 'admin',
      Origin: base,
      'Content-Type': 'application/json',
      'X-SPLICE-CSRF': '1',
      ...headers,
    },
    ...(method === 'POST' ? { body } : {}),
  });
}

for (const catalog of catalogs) {
  test(`${catalog.noun}: deletes exactly the requested row despite overlapping IDs and submitted repository names`, async () => {
    const other = catalogs.find((entry) => entry !== catalog);
    const otherBefore = clone(storage.get(other.model));
    const response = await remove(
      catalog,
      42,
      {},
      JSON.stringify({ repository: 'slc_item_catalog', catalog_type: other.model.name, ids: [41, 42, 43] }),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      success: true,
      deleted: true,
      id: 42,
      message: `Deleted ${catalog.noun} “${catalog.title}”.`,
    });
    assert.deepEqual([...storage.get(catalog.model).keys()], [41, 43]);
    assert.deepEqual(storage.get(other.model), otherBefore);
    assert.deepEqual(events, [
      ['begin'],
      ['repository', catalog.model.name],
      ['lock', catalog.model.name, 42],
      ['remove', catalog.model.name, 42],
      ['commit'],
    ]);
  });

  test(`${catalog.noun}: invalid, zero, negative, fractional and unsafe IDs never start a transaction`, async () => {
    for (const id of ['abc', '0', '-1', '1.5', '1e2', '42abc', '9007199254740992', '42%20', 'urn%3Afixture%3A42']) {
      const response = await remove(catalog, id);
      assert.equal(response.status, 400, id);
      assert.deepEqual(await response.json(), { success: false, message: `Invalid ${catalog.noun} ID.` });
    }
    assert.deepEqual(events, []);
  });

  test(`${catalog.noun}: nonexistent and repeated deletion return 404 without further removal`, async () => {
    assert.equal((await remove(catalog, 999)).status, 404);
    assert.equal((await remove(catalog)).status, 200);
    assert.equal((await remove(catalog)).status, 404);
    assert.equal(events.filter(([kind]) => kind === 'remove').length, 1);
    assert.deepEqual([...storage.get(catalog.model).keys()], [41, 43]);
  });

  test(`${catalog.noun}: authentication and strict administrator roles are required`, async () => {
    for (const [role, status] of [
      ['anonymous', 401],
      ['unauthenticated-admin', 401],
      ['contributor', 403],
      ['malformed', 403],
    ]) {
      const response = await remove(catalog, 42, { 'x-test-role': role });
      assert.equal(response.status, status);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    assert.deepEqual(events, []);
  });

  test(`${catalog.noun}: origin, CSRF, fetch-site and JSON requirements reject requests before persistence`, async () => {
    for (const headers of [
      { Origin: null },
      { Origin: 'null' },
      { Origin: 'https://attacker.test' },
      { Origin: `http://localhost:${server.address().port}` },
      { 'X-SPLICE-CSRF': null },
      { 'Content-Type': 'text/plain' },
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      { 'Sec-Fetch-Site': 'cross-site' },
      { Origin: 'https://attacker.test', 'X-Forwarded-Host': 'attacker.test', 'X-Forwarded-Proto': 'https' },
    ]) {
      const merged = {
        'x-test-role': 'admin',
        Origin: base,
        'Content-Type': 'application/json',
        'X-SPLICE-CSRF': '1',
        ...headers,
      };
      for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
      const response = await fetch(`${base}${catalog.path}/42`, { method: 'POST', headers: merged, body: '{}' });
      assert.equal(response.status, 403);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), {
        success: false,
        message: 'Deletion requires a same-origin catalog request. Reload the page and try again.',
      });
    }
    assert.deepEqual(events, []);
  });

  test(`${catalog.noun}: invalid configured origins fail closed`, async () => {
    for (const configured of ['', 'not a URL', 'data:text/plain,invalid', 'ftp://fixture.test']) {
      process.env.baseURL = configured;
      const response = await remove(catalog);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), {
        success: false,
        message: 'Catalog deletion is unavailable: application origin is not configured.',
      });
    }
    assert.deepEqual(events, []);
  });

  for (const stage of ['load', 'remove', 'commit', 'foreign-key', 'legacy-foreign-key']) {
    test(`${catalog.noun}: ${stage} failure rolls back and exposes no database details`, async () => {
      failure = stage;
      const before = new Map([...storage].map(([model, rows]) => [model, clone(rows)]));
      const response = await remove(catalog);
      assert.equal(response.status, stage.includes('foreign-key') ? 409 : 500);
      const result = await response.json();
      assert.equal(result.success, false);
      assert.equal(result.deleted, undefined);
      assert.doesNotMatch(result.message, /Private|SQL|constraint/);
      assert.deepEqual(storage, before);
      assert.equal(events.filter(([kind]) => kind === 'begin').length, 1);
      assert.equal(events.at(-1)[0], 'rollback-or-uncertain');
    });
  }

  test(`${catalog.noun}: a lost commit acknowledgement is not retried or reported as success`, async () => {
    failure = 'uncertain-commit';
    const response = await remove(catalog);
    assert.equal(response.status, 500);
    assert.match((await response.json()).message, /could not be confirmed.*Refresh/);
    assert.equal(storage.get(catalog.model).has(42), false);
    assert.equal(events.filter(([kind]) => kind === 'remove').length, 1);
    failure = null;
    assert.equal((await remove(catalog)).status, 404);
  });

  test(`${catalog.noun}: no successful response or visible removal before commit`, async () => {
    const ready = deferred(),
      release = deferred();
    onBeforeCommit = async () => {
      ready.resolve();
      await release.promise;
    };
    let settled = false;
    const pending = remove(catalog).then((response) => {
      settled = true;
      return response;
    });
    await ready.promise;
    try {
      assert.equal(settled, false);
      assert.equal(storage.get(catalog.model).has(42), true);
    } finally {
      release.resolve();
    }
    assert.equal((await pending).status, 200);
    assert.equal(storage.get(catalog.model).has(42), false);
  });

  test(`${catalog.noun}: concurrent deletion requests serialize and only one removes the row`, async () => {
    const responses = await Promise.all([remove(catalog), remove(catalog)]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 404]);
    assert.equal(events.filter(([kind]) => kind === 'remove').length, 1);
  });

  test(`${catalog.noun}: a concurrent writer completes before the locked lookup and is not overwritten`, async () => {
    const ready = deferred(),
      release = deferred();
    const writer = withLock(async () => {
      ready.resolve();
      await release.promise;
      storage.get(catalog.model).get(42)[catalog.noun === 'tool' ? 'platform_name' : 'title'] = 'Updated title';
      storage.get(catalog.model).get(41).description = 'Unrelated concurrent change';
    });
    await ready.promise;
    const pending = remove(catalog);
    release.resolve();
    await writer;
    const response = await pending;
    assert.equal(response.status, 200);
    assert.match((await response.json()).message, /Updated title/);
    assert.equal(storage.get(catalog.model).get(41).description, 'Unrelated concurrent change');
  });

  test(`${catalog.noun}: GET does not execute deletion`, async () => {
    assert.equal((await remove(catalog, 42, {}, '{}', 'GET')).status, 404);
    assert.deepEqual(events, []);
  });
}

test('Dataset title falls back to dataset_name and then Dataset without changing identity', async () => {
  for (const [id, row, title] of [
    [41, { title: ' ', dataset_name: 'Named dataset' }, 'Named dataset'],
    [42, { title: null }, 'Dataset'],
  ]) {
    storage.get(dataset_catalog).set(id, { id, ...row });
    const response = await remove(catalogs[1], id);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).message, `Deleted dataset “${title}”.`);
  }
});
