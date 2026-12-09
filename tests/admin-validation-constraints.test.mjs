import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  constraintFindings,
  constraintRecordPresentation,
  constraintJobLinks,
  isValidationConstraintList,
  propertyLabel,
  storedText,
} from '../src/admin-panel/components/validationConstraints.js';

test('constraint findings retain every stored message and severity, including unknown and legacy values', () => {
  const raw = {
    required: { message: 'A title is required', severity: 'error' },
    old: 'Legacy message',
    odd: { message: '<script>not markup</script>', severity: 'critical' },
    warning: { message: 'Check URL', severity: 'warning' },
    notice: { message: 'Already exists', severity: 'notice' },
  };
  const result = constraintFindings(raw);
  assert.equal(result.length, 5);
  assert.deepEqual(
    result.map((item) => item.message),
    ['A title is required', 'Legacy message', '<script>not markup</script>', 'Check URL', 'Already exists'],
  );
  assert.deepEqual(
    result.map((item) => item.severity),
    ['error', '—', 'critical', 'warning', 'notice'],
  );
  assert.deepEqual(
    result.map((item) => item.tone),
    ['error', 'unknown', 'unknown', 'warning', 'notice'],
  );
  assert.deepEqual(constraintFindings(JSON.stringify(raw)), result);
});

test('constraint presentation handles absent, malformed, numeric, array and incomplete findings without severity defaults', () => {
  for (const value of [null, undefined, '', {}, []]) assert.deepEqual(constraintFindings(value), []);
  assert.equal(constraintFindings('{bad json')[0].message, '{bad json');
  assert.equal(constraintFindings(42)[0].message, '42');
  assert.equal(constraintFindings('null')[0].message, 'null');
  assert.equal(constraintFindings(false)[0].message, 'false');
  assert.equal(constraintFindings([{ message: 'one', severity: 'notice' }, { message: 'two' }]).length, 2);
  assert.deepEqual(constraintFindings({ one: { unexpected: true }, two: { severity: 'warning' } }), [
    {
      key: 'one',
      message: '{"unexpected":true}',
      messageMissing: false,
      severityMissing: true,
      severity: '—',
      tone: 'unknown',
    },
    { key: 'two', message: '—', messageMissing: true, severityMissing: false, severity: 'warning', tone: 'warning' },
  ]);
  assert.equal(storedText(0), '0');
  assert.equal(storedText(null), '—');
});

test('constraint property labels and associated links preserve original IDs and relative destinations', () => {
  assert.equal(propertyLabel('persistentID'), 'Persistent ID');
  assert.equal(propertyLabel('resource_url'), 'Resource URL');
  assert.equal(propertyLabel('iframeURL'), 'Iframe URL');
  assert.equal(propertyLabel(undefined), '—');
  assert.equal(constraintJobLinks({ params: {} }), null);
  assert.equal(constraintJobLinks({ params: { job_id: 4 } }), null);
  assert.deepEqual(constraintJobLinks({ params: { job_id: 'legacy/id?x=1' } }), {
    id: 'legacy/id?x=1',
    show: '/admin/resources/ValidationJob/records/legacy%2Fid%3Fx%3D1/show',
    review: '/review/legacy%2Fid%3Fx%3D1',
  });
  assert.equal(
    isValidationConstraintList({
      id: 'OntologyClasses',
      listProperties: [{ custom: { spliceValidationConstraints: true } }],
    }),
    false,
  );
});

test('record presentation accepts only exact verified Content references, never filename-derived titles', () => {
  const id = 'https://example.test/path/filename_that_is_not_a_title.html';
  const record = { params: { persistentID: id } };
  assert.deepEqual(constraintRecordPresentation(record), { text: id, title: id, href: null });
  record.catalogReference = { id: 123, persistentID: id, title: 'Actual stored title' };
  assert.deepEqual(constraintRecordPresentation(record), {
    text: 'Actual stored title',
    title: id,
    href: '/admin/resources/slc_item_catalog/records/123/show',
  });
  for (const invalid of [
    { id: '123', persistentID: id, title: 'Bad' },
    { id: 0, persistentID: id, title: 'Bad' },
    { id: 123, persistentID: id + '/', title: 'Bad' },
  ]) {
    record.catalogReference = invalid;
    assert.equal(constraintRecordPresentation(record).href, null);
    assert.equal(constraintRecordPresentation(record).text, id);
  }
  for (const value of [null, undefined, '', '  '])
    assert.equal(constraintRecordPresentation({ params: { persistentID: value } }).text, 'Unknown record');
  assert.equal(constraintRecordPresentation({ params: { persistentID: id + 'x'.repeat(100) } }).text.length, 61);
  record.catalogReference = { id: 123, persistentID: id, title: ' ' };
  assert.equal(constraintRecordPresentation(record).text, id);
  const dash = constraintFindings({ literal: { message: '—', severity: '—' } })[0];
  assert.equal(dash.messageMissing, false);
  assert.equal(dash.severityMissing, false);
});
