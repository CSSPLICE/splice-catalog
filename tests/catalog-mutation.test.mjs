import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { requireCatalogMutation } from '../src/middleware/catalogMutation.ts';

const originalBaseURL = process.env.baseURL;
beforeEach(() => {
  process.env.baseURL = 'https://catalog.example.test/application';
});
after(() => {
  if (originalBaseURL === undefined) delete process.env.baseURL;
  else process.env.baseURL = originalBaseURL;
});

function run(operation, { role = ['admin'], headers = {}, json = true } = {}) {
  const requestHeaders = { origin: 'https://catalog.example.test', 'x-splice-csrf': '1', ...headers };
  const request = {
    oidc: { user: { 'https://roles': role } },
    get: (key) => requestHeaders[key],
    is: (type) => json && type === 'application/json',
  };
  const result = { status: 200, next: false, headers: {} };
  const response = {
    set(key, value) {
      result.headers[key] = value;
      return this;
    },
    status(status) {
      result.status = status;
      return this;
    },
    json(body) {
      result.body = body;
      return this;
    },
  };
  requireCatalogMutation(operation)(request, response, () => {
    result.next = true;
  });
  assert.equal(result.headers['Cache-Control'], 'no-store');
  return result;
}

for (const operation of ['Deletion', 'Update']) {
  test(`${operation}: preserves successful same-origin SLC middleware behavior`, () => {
    assert.equal(run(operation).next, true);
    assert.equal(run(operation, { role: ['contributor', 'admin'] }).next, true);
  });
  test(`${operation}: preserves administrator rejection response before origin validation`, () => {
    process.env.baseURL = '';
    for (const role of [undefined, null, 'admin', ['contributor'], { admin: true }]) {
      const result = run(operation, { role: role === undefined ? [] : role });
      assert.equal(result.status, 403);
      assert.equal(result.next, false);
      assert.deepEqual(result.body, { success: false, message: 'Administrator role required.' });
    }
  });
  test(`${operation}: preserves exact origin/header/content-type rejection and messages`, () => {
    for (const options of [
      { headers: { origin: undefined } },
      { headers: { origin: 'null' } },
      { headers: { origin: 'https://sibling.example.test' } },
      { headers: { origin: 'http://catalog.example.test' } },
      { headers: { origin: 'https://catalog.example.test:444' } },
      { headers: { origin: 'https://catalog.example.test/' } },
      { headers: { 'sec-fetch-site': 'cross-site' } },
      { headers: { 'x-splice-csrf': undefined } },
      { headers: { 'x-splice-csrf': 'true' } },
      { json: false },
      {
        headers: {
          origin: 'https://attacker.test',
          host: 'attacker.test',
          'x-forwarded-host': 'attacker.test',
          'x-forwarded-proto': 'https',
        },
      },
    ]) {
      const result = run(operation, options);
      assert.equal(result.status, 403);
      assert.equal(result.next, false);
      assert.deepEqual(result.body, {
        success: false,
        message: `${operation} requires a same-origin catalog request. Reload the page and try again.`,
      });
    }
  });
  test(`${operation}: preserves fail-closed configuration response and no-store`, () => {
    for (const origin of ['', 'not a URL', 'data:text/plain,invalid', 'ftp://catalog.example.test']) {
      process.env.baseURL = origin;
      const result = run(operation);
      assert.equal(result.status, 503);
      assert.equal(result.next, false);
      assert.deepEqual(result.body, {
        success: false,
        message: `Catalog ${operation.toLowerCase()} is unavailable: application origin is not configured.`,
      });
    }
  });
}
