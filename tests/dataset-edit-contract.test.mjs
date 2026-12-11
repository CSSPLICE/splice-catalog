import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DATASET_EDIT_SCHEMA,
  DATASET_EDIT_FIELDS,
  datasetEditFields,
  parseDatasetEditPayload,
  validateDatasetEdit,
} from '../src/dtos/DatasetCatalogEditDTO.ts';
import { catalogReturnPath } from '../src/utils/catalogNavigation.ts';

// Always-run contract tests; the companion MySQL suite verifies real storage,
// row locking, original migration DDL, routes, middleware and browser behavior.
const current = () => ({
  title: 'Legacy dataset',
  data_type: 'Programming; surveys',
  keywords: '[ "education, research" ]',
  contributors: '[ {"displayName":"Author"} ]',
  publication_year: null,
  sample_size: '~350',
  data_collection_start_date: 'Spring 2015',
  fairness_score: 'Total score: 27%\nFindability: 2.5 of 7',
});

test('Dataset editing accepts only a plain object of explicitly listed metadata fields', () => {
  for (const body of [
    null,
    [],
    'title',
    { id: 1 },
    { catalog_type: 'DatasetCatalog' },
    { format: 'CSV' },
    { lti_credentials: 'private' },
    JSON.parse('{"__proto__":{}}'),
    Object.create({ title: 'inherited' }),
  ])
    assert.ok('error' in parseDatasetEditPayload(body));
  assert.deepEqual(parseDatasetEditPayload({ title: 'New title' }), { payload: { title: 'New title' } });
  assert.equal(DATASET_EDIT_FIELDS.length, 44);
});

test('Dataset scalar corrections preserve unrelated legacy metadata and unchanged submissions are no-ops', () => {
  const row = current();
  assert.deepEqual(validateDatasetEdit({ title: 'New title' }, row), { changes: { title: 'New title' }, errors: {} });
  assert.deepEqual(validateDatasetEdit(row, row), { changes: {}, errors: {} });
  assert.equal(row.keywords, '[ "education, research" ]');
});

test('Dataset text, numbers, dates and URL fields follow explicit parsing rules', () => {
  const row = current();
  for (const [payload, changes] of [
    [
      { publication_year: '2024', number_of_semesters: '0' },
      { publication_year: 2024, number_of_semesters: 0 },
    ],
    [
      { publication_year: '', description: null, country: '' },
      { description: null, country: '' },
    ],
    [
      { task_number: '6 assignments', sample_size: '~350', units_number: 'Total: 100' },
      { task_number: '6 assignments', units_number: 'Total: 100' },
    ],
    [{ data_collection_start_date: '2024-02-29' }, { data_collection_start_date: '2024-02-29' }],
    [{ resource_url: ' https://example.test/data ' }, { resource_url: 'https://example.test/data' }],
  ])
    assert.deepEqual(validateDatasetEdit(payload, row), { changes, errors: {} });
  for (const [field, value] of [
    ['publication_year', 1.5],
    ['publication_year', 10000],
    ['number_of_semesters', -1],
    ['number_of_semesters', '1e3'],
    ['data_collection_start_date', '2023-02-29'],
    ['data_collection_start_date', '0000'],
    ['related_publication_url', '//evil.test'],
    ['resource_url', 'https://user:pass@example.test'],
    ['resource_url', 'javascript:alert(1)'],
    ['resource_url', 'https://example.test/\\evil'],
    ['title', null],
    ['title', ' '],
  ])
    assert.ok(validateDatasetEdit({ [field]: value }, row).errors[field], field);
});

test('Dataset JSON arrays are serialized explicitly; formatting-only edits preserve stored bytes', () => {
  const row = current();
  assert.deepEqual(
    validateDatasetEdit({ keywords: '["education, research"]', contributors: '[{ "displayName": "Author"}]' }, row),
    { changes: {}, errors: {} },
  );
  assert.deepEqual(validateDatasetEdit({ keywords: '[ "CSV, JSON", "日本語" ]' }, row), {
    changes: { keywords: '["CSV, JSON","日本語"]' },
    errors: {},
  });
  for (const value of ['[1]', '{}', '[broken', [], { value: 'bad' }])
    assert.ok(validateDatasetEdit({ keywords: value }, row).errors.keywords);
  for (const value of ['[{"unknown":"private"}]', '[null]', '[{"displayName":42}]'])
    assert.ok(validateDatasetEdit({ contributors: value }, row).errors.contributors);
});

test('Dataset unknown structures and missing contributors cannot be overwritten or exposed in editor fields', () => {
  for (const value of [null, '', '[broken', '[object Object]', '{"private":"secret"}', '[{"unknown":"secret"}]']) {
    const row = { ...current(), contributors: value };
    const field = datasetEditFields(row).find((f) => f.name === 'contributors');
    assert.equal(field.locked, true);
    assert.equal(field.value, '');
    assert.ok(validateDatasetEdit({ contributors: '[]' }, row).errors.contributors);
    assert.deepEqual(validateDatasetEdit({ title: 'New' }, row).changes, { title: 'New' });
  }
  assert.ok(validateDatasetEdit({ data_type: '["new format"]' }, current()).errors.data_type);
});

test('Dataset lengths measure VARCHAR characters and TEXT UTF-8 bytes', () => {
  for (const [field, { kind }] of Object.entries(DATASET_EDIT_SCHEMA)) {
    if (kind === 'short') {
      assert.equal(validateDatasetEdit({ [field]: '😀'.repeat(255) }, current()).errors[field], undefined);
      assert.ok(validateDatasetEdit({ [field]: '😀'.repeat(256) }, current()).errors[field]);
    }
    if (kind === 'text') {
      assert.equal(validateDatasetEdit({ [field]: 'a'.repeat(65535) }, current()).errors[field], undefined);
      assert.ok(validateDatasetEdit({ [field]: '😀'.repeat(16384) }, current()).errors[field]);
    }
  }
});

test('Dataset safe navigation is explicitly scoped to public Dataset routes', () => {
  for (const path of ['/datasetcatalog?filter=a#records', '/datasetcatalog/item/41#data'])
    assert.equal(catalogReturnPath(path, 'datasets'), path);
  for (const path of [
    '/toolcatalog',
    '/catalog',
    '/admin',
    '//evil.test',
    '/datasetcatalog/item/0',
    '/datasetcatalog/item/9007199254740992',
    '/datasetcatalog/item/41/edit',
  ])
    assert.equal(catalogReturnPath(path, 'datasets'), '/datasetcatalog');
});

test('Dataset unknown JSON fairness scores are preserved until a score schema is established', () => {
  const row = { ...current(), fairness_score: '{"score":27}' };
  assert.equal(datasetEditFields(row).find((f) => f.name === 'fairness_score').locked, true);
  assert.ok(validateDatasetEdit({ fairness_score: 'Total score: 50%' }, row).errors.fairness_score);
  assert.deepEqual(validateDatasetEdit({ title: 'Correction' }, row).changes, { title: 'Correction' });
  assert.ok(validateDatasetEdit({ fairness_score: '{"score":50}' }, current()).errors.fairness_score);
});

test('Dataset clearing an already-null integer is a no-op', () => {
  assert.deepEqual(
    validateDatasetEdit({ publication_year: '', number_of_semesters: '' }, { ...current(), number_of_semesters: null }),
    { changes: {}, errors: {} },
  );
});
