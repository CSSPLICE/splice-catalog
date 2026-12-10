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
import {
  findingMessageParts,
  storedFindingPresentation,
} from '../src/admin-panel/components/storedFindingPresentation.js';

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

test('update heading requires the exact stored duplicate notice, property, and original identifier', () => {
  const id = 'https://example.test/record?literal=%22value%22#original';
  const record = { params: { property: 'persistentID', persistentID: id } };
  const notice = constraintFindings({
    duplicate: { message: `existing record with persistentID "${id}" was updated`, severity: 'notice' },
  })[0];
  assert.deepEqual(storedFindingPresentation(notice, record), {
    heading: 'Existing record updated',
    summary: 'A record with the same Persistent ID already existed and was updated.',
    persistentID: id,
  });
  for (const value of [
    { ...notice, severity: 'warning' },
    { ...notice, severity: 'error' },
    { ...notice, severity: 'critical' },
    { ...notice, message: 'A duplicate record already exists.' },
    { ...notice, message: notice.message + ' but the save failed' },
    { ...notice, message: 'This record was not updated.' },
  ])
    assert.equal(storedFindingPresentation(value, record).heading, 'Duplicate record');
  assert.equal(
    storedFindingPresentation(notice, { params: { ...record.params, property: 'title' } }).heading,
    'Duplicate record',
  );
  assert.equal(
    storedFindingPresentation(notice, { params: { ...record.params, persistentID: id + '/different' } }).heading,
    'Duplicate record',
  );
  assert.equal(storedFindingPresentation(notice, record, [notice, { severity: 'error' }]).heading, 'Duplicate record');
});

test('known rule headings stay neutral and unknown names never receive invented explanations', () => {
  const headings = {
    isNotEmpty: 'Required value',
    isString: 'Text value expected',
    isArray: 'List value expected',
    isUrl: 'URL format',
    reachable: 'URL reachability',
  };
  for (const [key, heading] of Object.entries(headings)) {
    const finding = constraintFindings({ [key]: { message: 'Actual stored message', severity: 'warning' } })[0];
    assert.deepEqual(storedFindingPresentation(finding, { params: {} }), { heading });
    assert.equal(finding.message, 'Actual stored message');
  }
  for (const key of ['customCheck', '__proto__', 'constructor', ''])
    assert.deepEqual(storedFindingPresentation({ key, severity: 'notice', message: 'Original' }, { params: {} }), {
      heading: 'Validation finding',
    });
});

test('URL candidates retain complete bytes and original message text without stripping ambiguous punctuation', () => {
  const first = 'https://example.test/path?a=1%20two&b=2#fragment',
    second = 'https://example.test/(literal).';
  const message = `Read "${first}" and '${second}' for the stored details.`;
  const parts = findingMessageParts(message);
  assert.equal(parts.map((part) => part.text).join(''), message);
  assert.deepEqual(
    parts.filter((part) => part.candidateURL).map((part) => part.text),
    [first, second],
  );
  for (const message of [
    'Plain text',
    'javascript:alert(1)',
    'See https://example.test/ambiguous.',
    '<script>stored markup</script>',
  ]) {
    assert.equal(
      findingMessageParts(message)
        .map((part) => part.text)
        .join(''),
      message,
    );
    assert.equal(
      findingMessageParts(message).some((part) => part.candidateURL),
      false,
    );
  }
  assert.equal(
    findingMessageParts(`url ${first} for field iframe_url could not be reached`).filter((part) => part.candidateURL)[0]
      .text,
    first,
  );
});

test('recognized unreachable messages use only their stored outcome; conflicting errors never become update summaries', () => {
  const url = 'https://example.test/long?complete=value#original';
  const warning = constraintFindings({
    reachable: { message: `url ${url} for field iframe_url could not be reached`, severity: 'warning' },
  })[0];
  assert.deepEqual(storedFindingPresentation(warning, { params: {} }), {
    heading: 'URL reachability',
    summary: 'The stored URL could not be reached.',
    url,
  });
  for (const message of [
    'URL could not be reached for an unknown reason',
    `url ${url} for field iframe_url could not be reached but later succeeded`,
  ])
    assert.deepEqual(storedFindingPresentation({ ...warning, message }, { params: {} }), {
      heading: 'URL reachability',
    });
  const record = { params: { property: 'persistentID', persistentID: url } };
  const duplicate = constraintFindings({
    duplicate: { message: `existing record with persistentID "${url}" was updated`, severity: 'notice' },
  })[0];
  const neutral = storedFindingPresentation(duplicate, record, [duplicate, { severity: 'error' }]);
  assert.equal(neutral.heading, 'Duplicate record');
  assert.ok(!neutral.summary.includes('updated'));
  assert.equal(duplicate.message, `existing record with persistentID "${url}" was updated`);
});

test('different stored Persistent IDs remain explicit references without claiming this record was updated', () => {
  const own = 'https://example.test/own',
    other = own + '/';
  const record = { params: { property: 'persistentID', persistentID: own } };
  const finding = constraintFindings({
    duplicate: { message: `existing record with persistentID "${other}" was updated`, severity: 'notice' },
  })[0];
  const presentation = storedFindingPresentation(finding, record);
  assert.equal(presentation.persistentID, other, 'Do not normalize distinct stored values into one ID');
  assert.equal(presentation.heading, 'Duplicate record');
  assert.ok(presentation.summary.includes('different Persistent ID'));
  assert.equal(finding.message, `existing record with persistentID "${other}" was updated`);
});
