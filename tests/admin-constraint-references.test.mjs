import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addConstraintActionCatalogReferences,
  addConstraintCatalogReferences,
} from '../src/admin-panel/constraint-catalog-references.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';

const request = { method: 'get', params: { resourceId: 'ValidationJobConstraint', action: 'list' } };
const row = (id, persistentID) => ({
  id: String(id),
  params: {
    id,
    persistentID,
    job_id: 'historical-job',
    'constraints.required.message': 'Historical message',
    'constraints.required.severity': 'error',
  },
  catalogReference: { title: 'Stale enrichment' },
});
const response = (ids) => ({
  records: ids.map((id, index) => row(index + 1, id)),
  meta: { total: ids.length, page: 2, perPage: 25, direction: 'desc', sortBy: 'id' },
});
const actor = { email: 'admin@example.test' };
function context({ listAllowed = true, showAllowed = () => true, visible = () => true } = {}) {
  const resource = {
    id: () => 'slc_item_catalog',
    idName: () => 'id',
    decorate: () => ({
      actions: {
        list: {
          isAccessible: (current) => {
            assert.equal(current, actor);
            return listAllowed;
          },
        },
        show: {
          isAccessible: (current, record) => {
            assert.equal(current, actor);
            return showAllowed(record);
          },
          isVisible: (current, record) => {
            assert.equal(current, actor);
            return visible(record);
          },
        },
      },
    }),
  };
  return {
    currentAdmin: actor,
    resource: { id: () => 'ValidationJobConstraint' },
    _admin: {
      findResource: (id) => {
        assert.equal(id, 'slc_item_catalog');
        return resource;
      },
    },
  };
}

test('one bounded parameterized page batch deduplicates exact historical IDs and returns only stored titles/numeric IDs', async () => {
  const original = slc_item_catalog.find;
  const ids = ['https://example.test/a', 'https://example.test/b', 'https://example.test/a'];
  const output = response(ids),
    historical = structuredClone(output.records.map((record) => record.params));
  let calls = 0;
  slc_item_catalog.find = async (options) => {
    calls++;
    assert.deepEqual(options.select, { id: true, persistentID: true, title: true });
    assert.deepEqual(options.where.persistentID.value, ids.slice(0, 2));
    assert.equal(options.where.persistentID.type, 'in');
    assert.equal(options.take, 2);
    return [
      { id: 91, persistentID: ids[0], title: 'Stored title', description: 'Must not escape' },
      { id: 92, persistentID: ids[1], title: null },
    ];
  };
  try {
    assert.equal(await addConstraintCatalogReferences(output, request, context()), output);
    assert.equal(calls, 1);
    assert.deepEqual(
      output.records.map((record) => record.params),
      historical,
    );
    assert.deepEqual(output.records[0].catalogReference, { id: 91, persistentID: ids[0], title: 'Stored title' });
    assert.deepEqual(output.records[2].catalogReference, output.records[0].catalogReference);
    assert.equal(output.records[1].catalogReference.title, null);
    assert.equal(output.meta.total, 3);
    assert.equal(output.meta.page, 2);
    assert.equal(output.meta.catalogRecordLookup, 'complete');
  } finally {
    slc_item_catalog.find = original;
  }
});

test('exact post-check rejects collation-like mismatches, malformed numeric IDs, ambiguous matches and denied Show', async () => {
  const original = slc_item_catalog.find;
  const output = response(['CaseSensitive', 'bad-id', 'duplicate', 'denied', 'not found', '%literal_needle']);
  slc_item_catalog.find = async () => [
    { id: 1, persistentID: 'casesensitive', title: 'Wrong case' },
    { id: '2', persistentID: 'bad-id', title: 'Unsafe ID' },
    { id: 3, persistentID: 'duplicate', title: 'First' },
    { id: 4, persistentID: 'duplicate', title: 'Second' },
    { id: 5, persistentID: 'denied', title: 'Forbidden title' },
    { id: 6, persistentID: '%literal_needle', title: 'Exact literal' },
  ];
  try {
    await addConstraintCatalogReferences(output, request, context({ showAllowed: (record) => record.params.id !== 5 }));
    assert.ok(output.records.slice(0, 5).every((record) => !record.catalogReference));
    assert.equal(output.records[5].catalogReference.title, 'Exact literal');
  } finally {
    slc_item_catalog.find = original;
  }
});

test('lookup failures are nonfatal, never retried, and never alter original validation fields', async () => {
  const original = slc_item_catalog.find;
  let calls = 0;
  slc_item_catalog.find = async () => {
    calls++;
    throw new Error('Fixture unavailable');
  };
  const output = response(['urn:historical']),
    before = structuredClone(output.records[0].params);
  try {
    await addConstraintCatalogReferences(output, request, context());
    assert.equal(calls, 1);
    assert.equal(output.meta.catalogRecordLookup, 'unavailable');
    assert.equal(output.records[0].catalogReference, undefined);
    assert.deepEqual(output.records[0].params, before);
  } finally {
    slc_item_catalog.find = original;
  }
});

test('empty/missing/oversized pages and denied catalog list access never issue queries', async () => {
  const original = slc_item_catalog.find;
  slc_item_catalog.find = async () => assert.fail('Lookup not allowed');
  try {
    for (const ids of [[], [null, undefined, '', ' ', 'x'.repeat(256)], Array(501).fill('urn:one')]) {
      const output = response(ids);
      await addConstraintCatalogReferences(output, request, context());
      assert.ok(output.records.every((record) => !record.catalogReference));
    }
    const denied = response(['urn:one']);
    await addConstraintCatalogReferences(denied, request, context({ listAllowed: false }));
    assert.equal(denied.meta.catalogRecordLookup, 'restricted');
  } finally {
    slc_item_catalog.find = original;
  }
});

test('maximum native page stays bounded to 500 unique identifiers in one query', async () => {
  const original = slc_item_catalog.find;
  let calls = 0;
  slc_item_catalog.find = async (options) => {
    calls++;
    assert.equal(options.take, 500);
    assert.equal(options.where.persistentID.value.length, 500);
    return [];
  };
  try {
    await addConstraintCatalogReferences(
      response(Array.from({ length: 500 }, (_, index) => `urn:${index}`)),
      request,
      context(),
    );
    assert.equal(calls, 1);
  } finally {
    slc_item_catalog.find = original;
  }
});

test('Show and read-only native deletion previews reuse the exact verified lookup without altering stored fields', async () => {
  const original = slc_item_catalog.find;
  let calls = 0;
  slc_item_catalog.find = async () => {
    calls++;
    return [{ id: 91, persistentID: 'urn:historical', title: 'Verified title' }];
  };
  try {
    for (const action of ['show', 'delete', 'bulkDelete']) {
      const record = row(1, 'urn:historical'),
        params = structuredClone(record.params);
      const output = action === 'bulkDelete' ? { records: [record] } : { record };
      assert.equal(
        await addConstraintActionCatalogReferences(
          output,
          { ...request, params: { ...request.params, action } },
          context(),
        ),
        output,
      );
      assert.equal(record.catalogReference.title, 'Verified title');
      assert.deepEqual(record.params, params);
    }
    assert.equal(calls, 3);
    await addConstraintActionCatalogReferences(
      { record: row(1, 'urn:historical') },
      { ...request, method: 'post' },
      context(),
    );
    assert.equal(calls, 3, 'No lookups following destructive POSTs');
  } finally {
    slc_item_catalog.find = original;
  }
});
