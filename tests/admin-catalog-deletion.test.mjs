import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  catalogDescriptor,
  deletionTarget,
  numericRecordId,
  classifyDeletion,
  deleteCatalogRecord,
} from '../src/admin-panel/components/catalogDeletion.js';

const resource = (id) => ({ id, listProperties: [{ custom: { spliceList: true } }] });
for (const [id, endpoint] of [
  ['slc_item_catalog', '/catalog/'],
  ['slc_tools_catalog', '/toolcatalog/'],
  ['dataset_catalog', '/datasetcatalog/'],
]) {
  const target = deletionTarget(resource(id), {
    id: 'urn:not-the-id',
    params: { id: 42001, persistentID: 'https://fixture.test/1', title: 'Title', platform_name: 'Platform' },
  });
  test(`${id}: immutable numeric target and exact same-origin POST contract`, async () => {
    assert.equal(target.id, 42001);
    assert.ok(Object.isFrozen(target));
    let requests = 0;
    const outcome = await deleteCatalogRecord(target, async (url, options) => {
      requests++;
      assert.equal(url, endpoint + '42001');
      assert.equal(options.method, 'POST');
      assert.equal(options.body, '{}');
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.redirect, 'error');
      assert.equal(options.cache, 'no-store');
      assert.deepEqual(options.headers, { 'Content-Type': 'application/json', 'X-SPLICE-CSRF': '1' });
      return new Response(JSON.stringify({ success: true, deleted: true, id: target.id }));
    });
    assert.equal(outcome.kind, 'deleted');
    assert.equal(requests, 1);
  });
  for (const value of [undefined, null, 0, -1, 1.2, '1e2', '42junk', 'urn:42', '9007199254740992', {}, true])
    test(`${id}: refuses deletion identifier ${JSON.stringify(value)}`, () => {
      assert.equal(numericRecordId(value), null);
      assert.equal(deletionTarget(resource(id), { id: 42, params: { id: value, persistentID: '42' } }), null);
    });
  for (const status of [401, 403])
    test(`${id}: handles plain-text authorization rejection ${status}`, () => {
      assert.equal(classifyDeletion({ status, ok: false }, null, target).kind, 'rejected');
    });
  for (const status of [400, 404, 409, 500, 502, 503])
    test(`${id}: classifies catalog error ${status}`, () => {
      const data = { success: false, message: 'Fixture message' };
      const kind =
        status === 404
          ? 'absent'
          : status === 400 || (status === 409 && id !== 'slc_item_catalog')
            ? 'rejected'
            : 'uncertain';
      assert.equal(classifyDeletion({ status, ok: false }, data, target).kind, kind);
    });
  test(`${id}: rejects mismatched, string and missing response IDs`, () => {
    for (const responseId of [1, '42001', undefined])
      assert.equal(
        classifyDeletion({ status: 200, ok: true }, { success: true, deleted: true, id: responseId }, target).kind,
        'uncertain',
      );
  });
  test(`${id}: connection loss and invalid JSON never replay the mutation`, async () => {
    for (const reply of [
      () => {
        throw new TypeError('Connection lost after commit');
      },
      () => new Response('<html>Unexpected gateway response</html>'),
    ]) {
      let requests = 0;
      const result = await deleteCatalogRecord(target, async () => {
        requests++;
        return reply();
      });
      assert.equal(result.kind, 'uncertain');
      assert.equal(requests, 1);
    }
  });
  test(`${id}: partial search cleanup is recognized only for Content`, () => {
    assert.equal(
      classifyDeletion({ status: 502, ok: false }, { success: false, deleted: true, id: target.id }, target).kind,
      id === 'slc_item_catalog' ? 'partial' : 'uncertain',
    );
  });
}
test('resource allowlist rejects unknown, inherited and non-redesigned resources before transport', async () => {
  for (const id of ['SearchAlias', 'ValidationJob', 'toString', '__proto__']) {
    assert.equal(catalogDescriptor(resource(id)), null);
    assert.equal(deletionTarget(resource(id), { params: { id: 42 } }), null);
    await assert.rejects(deleteCatalogRecord({ resourceId: id, id: 42 }, () => assert.fail('No request allowed')));
  }
  assert.equal(catalogDescriptor({ id: 'slc_item_catalog', listProperties: [] }), null);
});
test('Dataset name precedence and Content-only search warning', () => {
  for (const [params, title] of [
    [{ title: ' Title ', dataset_name: 'Legacy' }, 'Title'],
    [{ title: ' ', dataset_name: ' Legacy ' }, 'Legacy'],
    [{ title: null, dataset_name: null }, 'Dataset #42'],
  ]) {
    const target = deletionTarget(resource('dataset_catalog'), { params: { id: 42, ...params } });
    assert.equal(target.title, title);
    assert.doesNotMatch(target.warning, /search/);
  }
  assert.match(catalogDescriptor(resource('slc_item_catalog')).warning, /search index/);
  assert.doesNotMatch(catalogDescriptor(resource('slc_tools_catalog')).warning, /search/);
});
test('request timeout remains uncertain and sends exactly one mutation', async () => {
  const originalTimer = globalThis.setTimeout;
  globalThis.setTimeout = (callback) => {
    callback();
    return undefined;
  };
  let requests = 0;
  try {
    const target = deletionTarget(resource('slc_item_catalog'), { params: { id: 42 } });
    const outcome = await deleteCatalogRecord(target, async (url, options) => {
      requests++;
      assert.equal(options.signal.aborted, true);
      throw new DOMException('Timed out', 'AbortError');
    });
    assert.equal(outcome.kind, 'uncertain');
    assert.equal(requests, 1);
  } finally {
    globalThis.setTimeout = originalTimer;
  }
});
