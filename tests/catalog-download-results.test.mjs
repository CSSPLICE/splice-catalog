import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

// Exercise the real browser adapter with controlled selection/result state,
// including missing IDs that normal search refreshes prune before rendering.
const source = readFileSync(new URL('../src/public/js/searchparams.js', import.meta.url), 'utf8');
const parsed = ts.createSourceFile('searchparams.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const declarations = new Map();
function visit(node) {
  if (
    ts.isFunctionDeclaration(node) &&
    ['numericRecordId', 'syncDownloadButton', 'catalogDownloadRecords'].includes(node.name?.text)
  ) {
    declarations.set(node.name.text, node.getText(parsed));
  }
  ts.forEachChild(node, visit);
}
visit(parsed);
assert.equal(declarations.size, 3);
const exportRecords = new Function(
  'items',
  declarations.get('catalogDownloadRecords') + '\nreturn catalogDownloadRecords(items);',
);
const metadataFields = [
  'catalog_type',
  'persistentID',
  'platform_name',
  'iframe_url',
  'license',
  'description',
  'author',
  'institution',
  'keywords',
  'features',
  'title',
  'programming_language',
  'natural_language',
  'protocol',
  'protocol_url',
];
const sync = new Function(
  'currentItems',
  'selectedRecordIds',
  'document',
  'filterResultsLoading',
  'filterResultsError',
  'bulkEnabled',
  'busy',
  [...declarations.values()].join('\n') + '\nreturn syncDownloadButton();',
);
const fixture = (id, title = `Record ${id}`) => ({ id, title, keywords: ['Trees'], description: 'Full metadata' });
function downloadState(items, ids = [], options = {}) {
  const selection = new Set(ids);
  const beforeItems = structuredClone(items);
  const button = {};
  const records = sync(
    items,
    selection,
    {
      getElementById: (id) => {
        assert.equal(id, 'downloadResultsBtn');
        return button;
      },
    },
    options.loading || false,
    options.error || false,
    options.admin ?? true,
    () => options.busy || false,
  );
  assert.deepEqual(items, beforeItems, 'download must not alter catalog metadata');
  assert.deepEqual([...selection], [...new Set(ids)], 'download must not alter existing selections');
  return { records, button };
}

test('no selection exports all returned records, preserving metadata and result order', () => {
  const items = [fixture(9), fixture(2), fixture(7)];
  const { records, button } = downloadState(items);
  assert.deepEqual(records, items);
  assert.equal(button.textContent, 'Download results (3)');
  assert.equal(button.disabled, false);
});

test('selection order and pagination do not replace returned catalog order', () => {
  const items = Array.from({ length: 62 }, (_, index) => fixture(((index * 17) % 62) + 1));
  const { records, button } = downloadState(items, [26, 35, 1]);
  assert.deepEqual(records, [items[0], items[2], items[27]]);
  assert.equal(button.textContent, 'Download selected (3)');
});

test('a missing selected ID blocks download instead of falling back to all results', () => {
  for (const ids of [[99], [1, 99]]) {
    const { records, button } = downloadState([fixture(1), fixture(2)], ids);
    assert.equal(records, null);
    assert.equal(button.disabled, true);
    assert.equal(button.textContent, `Download selected (${ids.length})`);
    assert.match(button.title, /could not be resolved reliably/);
  }
});

test('duplicate identities export once and conflicting selected metadata blocks download', () => {
  const item = fixture(1);
  for (const ids of [[], [1]]) {
    assert.deepEqual(downloadState([item, structuredClone(item)], ids).records, [item]);
    assert.equal(downloadState([item, fixture(1, 'Conflicting metadata')], ids).records, null);
  }
});

test('malformed identities cannot produce an incorrect download', () => {
  for (const id of [null, undefined, 0, -1, 'bad', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(downloadState([fixture(id)], [1]).records, null);
  }
});

test('loading, failed retrieval and pending admin operations block stale downloads', () => {
  for (const options of [{ loading: true }, { error: true }, { busy: true }]) {
    const { records, button } = downloadState([fixture(1)], [1], options);
    assert.equal(records, null);
    assert.equal(button.disabled, true);
  }
});

test('anonymous downloads do not require admin readiness, including empty results', () => {
  const item = fixture(1);
  assert.deepEqual(downloadState([item], [], { admin: false, busy: true }).records, [item]);
  const { records, button } = downloadState([], [], { admin: false });
  assert.deepEqual(records, []);
  assert.equal(button.textContent, 'Download results (0)');
  assert.equal(button.disabled, false);
});

const completeMetadata = (id = 1) => ({
  id,
  catalog_type: 'legacy-type',
  persistentID: `urn:download:árbol:${id}`,
  platform_name: 'Fixture platform',
  iframe_url: 'https://fixture.test/exercise?x=1&y=%E6%A8%B9#details',
  license: 'CC BY 4.0',
  description: 'Complete description: árbol, 樹, 🌲.\n'.repeat(100),
  author: ['First author', '第二作者'],
  institution: ['Fixture university'],
  keywords: ['Trees', 'árbol'],
  features: ['Practice'],
  title: `Exercise ${id}`,
  programming_language: ['Java', 'Python'],
  natural_language: ['en', 'es'],
  protocol: ['SPLICE', 'LTI 1.1'],
  protocol_url: ['https://fixture.test/launch?x=1&y=2', 'https://fixture.test/resource'],
  _formatted: { title: '<em>Exercise</em>' },
  _rankingScore: 0.95,
  validationResults: { id: 9 },
  unknownInternalField: 'private fixture data',
});

test('export allowlist preserves every supported field and excludes IDs and internal metadata', () => {
  const original = completeMetadata();
  const before = structuredClone(original);
  const [exported] = JSON.parse(JSON.stringify(exportRecords([original])));
  assert.deepEqual(Object.keys(exported), metadataFields);
  for (const field of metadataFields) {
    assert.deepEqual(exported[field], field === 'catalog_type' ? 'SLCItem' : original[field]);
  }
  assert.deepEqual(original, before);
  assert.equal(Object.hasOwn(exported, 'id'), false);
  assert.equal(Object.hasOwn(exported, '_formatted'), false);
  assert.equal(Object.hasOwn(exported, '_rankingScore'), false);
  assert.equal(Object.hasOwn(exported, 'validationResults'), false);
  assert.equal(Object.hasOwn(exported, 'unknownInternalField'), false);
});

test('export preserves missing, null, empty and optional values without inventing metadata', () => {
  const original = completeMetadata();
  delete original.license;
  delete original.protocol;
  original.protocol_url = null;
  original.programming_language = [];
  original.description = '';
  const [exported] = JSON.parse(JSON.stringify(exportRecords([original])));
  assert.equal(Object.hasOwn(exported, 'license'), false);
  assert.equal(Object.hasOwn(exported, 'protocol'), false);
  assert.equal(exported.protocol_url, null);
  assert.deepEqual(exported.programming_language, []);
  assert.equal(exported.description, '');
  assert.deepEqual(exportRecords([{}]), [{ catalog_type: 'SLCItem' }]);
  assert.deepEqual(exportRecords([]), []);
});

test('metadata projection preserves the approved selection, filter and all-results scopes', () => {
  const items = [completeMetadata(9), completeMetadata(2), completeMetadata(7)];
  const selected = downloadState(items, [7, 9]).records;
  assert.deepEqual(
    exportRecords(selected).map((item) => item.persistentID),
    [items[0].persistentID, items[2].persistentID],
  );
  assert.deepEqual(
    exportRecords(downloadState(items).records).map((item) => item.persistentID),
    items.map((item) => item.persistentID),
  );
  const filtered = items.filter((item) => item.id !== 2);
  assert.deepEqual(exportRecords(downloadState(filtered).records), exportRecords(selected));
});

test('allowlist matches the DTO, database entity and current submission example', async () => {
  const { CreateSLCItemDTO } = await import('../src/dtos/SLCItemDTO.ts');
  const { slc_item_catalog } = await import('../src/db/entities/SLCItemCatalog.ts');
  const { getMetadataStorage, validate } = await import('class-validator');
  const { getMetadataArgsStorage } = await import('typeorm');
  const dtoFields = [
    ...new Set(
      getMetadataStorage()
        .getTargetValidationMetadatas(CreateSLCItemDTO, '', false, false)
        .map((entry) => entry.propertyName),
    ),
  ];
  const entityFields = getMetadataArgsStorage()
    .columns.filter((column) => column.target === slc_item_catalog)
    .map((column) => column.propertyName);
  const instructions = readFileSync(new URL('../src/views/pages/instructions.ejs', import.meta.url), 'utf8');
  const example = JSON.parse(
    instructions
      .slice(instructions.indexOf('<!-- Examples -->'))
      .match(/<pre><code>(\{\s*"catalog_type": "SLCItem",[\s\S]*?\})<\/code><\/pre>/)[1],
  );
  assert.deepEqual([...metadataFields].sort(), dtoFields.sort());
  assert.deepEqual([...metadataFields, 'id'].sort(), entityFields.sort());
  assert.deepEqual([...metadataFields].sort(), Object.keys(example).sort());
  const dto = Object.assign(new CreateSLCItemDTO(), exportRecords([completeMetadata()])[0]);
  assert.deepEqual(await validate(dto), []);
});

test(
  'exported arrays pass the real upload parser and review flow with isolated storage',
  { timeout: 30000 },
  async (t) => {
    const { AppDataSource } = await import('../src/db/data-source.ts');
    const { slc_item_catalog } = await import('../src/db/entities/SLCItemCatalog.ts');
    const { slc_tools_catalog } = await import('../src/db/entities/SLCToolsCatalog.ts');
    const { dataset_catalog } = await import('../src/db/entities/DatasetCatalog.ts');
    const { ValidationJob } = await import('../src/db/entities/ValidationJob.ts');
    const { ValidationJobConstraint } = await import('../src/db/entities/ValidationJobConstraint.ts');
    const { BundleContentReconciliation } = await import('../src/db/entities/BundleContentReconciliation.ts');
    const { ValidationResults } = await import('../src/db/entities/ValidationResults.ts');
    const { default: viewRoutes } = await import('../src/routes/view.ts');
    const { default: express } = await import('express');
    const { once } = await import('node:events');
    const originals = Object.fromEntries(
      ['getRepository', 'initialize', 'createQueryRunner', 'transaction'].map((key) => [key, AppDataSource[key]]),
    );
    const ownRepository = Object.getOwnPropertyDescriptor(slc_item_catalog, 'getRepository');
    let server,
      created = [],
      saved = [],
      finishJob;
    const itemsRepository = {
      create: (item) => {
        created.push(structuredClone(item));
        return Object.assign(new slc_item_catalog(), item);
      },
      findOne: async () => null,
      save: async (item) => {
        saved.push(structuredClone(item));
        return item;
      },
    };
    const forbidden = () => {
      throw new Error('Live database or unexpected repository access is forbidden');
    };
    try {
      AppDataSource.initialize = AppDataSource.createQueryRunner = forbidden;
      AppDataSource.getRepository = (model) => {
        if (model === slc_item_catalog) return itemsRepository;
        if (model === ValidationJob)
          return {
            create: (job) => job,
            insert: async () => {},
            save: async (job) => {
              finishJob(structuredClone(job));
              return job;
            },
          };
        if (model === ValidationJobConstraint) return { create: (constraint) => constraint };
        if (model === BundleContentReconciliation) return { find: async () => [] };
        if ([slc_tools_catalog, dataset_catalog, ValidationResults].includes(model))
          return { create: forbidden, save: forbidden };
        return forbidden();
      };
      AppDataSource.transaction = async (work) => work({ getRepository: AppDataSource.getRepository });
      slc_item_catalog.getRepository = () => itemsRepository;
      const app = express();
      app.use((req, _res, next) => {
        req.oidc = { isAuthenticated: () => true, user: { sub: 'fixture-uploader', 'https://roles': ['contributor'] } };
        next();
      });
      app.head('/resource', (_req, res) => res.sendStatus(204));
      app.use(viewRoutes);
      server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const base = `http://127.0.0.1:${server.address().port}`;
      const originalOrigin = process.env.baseURL;
      process.env.baseURL = base;
      t.after(() => {
        if (originalOrigin === undefined) delete process.env.baseURL;
        else process.env.baseURL = originalOrigin;
      });
      const first = completeMetadata(9),
        second = completeMetadata(2);
      for (const item of [first, second]) {
        item.iframe_url = base + '/resource';
        item.protocol_url = [base + '/resource'];
      }
      const optional = { ...first };
      delete optional.license;
      delete optional.programming_language;
      optional.protocol = null;
      optional.protocol_url = [];
      for (const [name, records, expectedSaved] of [
        ['all results', [first, second], 2],
        ['selected and filtered record', [second], 1],
        ['optional and missing fields', [optional], 1],
        ['incomplete records retain existing validation failures', [{ persistentID: 'urn:incomplete' }], 0],
        ['empty results', [], 0],
      ]) {
        await t.test(name, async () => {
          created = [];
          saved = [];
          const terminal = new Promise((resolve) => {
            finishJob = resolve;
          });
          const exported = exportRecords(records);
          const form = new FormData();
          form.append('file', new Blob([JSON.stringify(exported)], { type: 'application/json' }), 'results.json');
          const response = await fetch(base + '/upload', {
            method: 'POST', body: form, redirect: 'manual', headers: { origin: base },
          });
          assert.equal(response.status, 303);
          assert.match(response.headers.get('location'), /^\/review\/[\w-]+$/);
          const job = await terminal;
          assert.equal(job.status, 'complete');
          assert.equal(job.catalog_type, records.length ? 'SLCItem' : null);
          assert.equal(job.total, records.length);
          assert.equal(job.processed, records.length);
          assert.equal(job.saved, expectedSaved);
          assert.equal(saved.length, expectedSaved);
          assert.deepEqual(created, JSON.parse(JSON.stringify(exported)));
          if (expectedSaved) {
            // Entity construction declares undefined properties, including the generated ID.
            assert.deepEqual(JSON.parse(JSON.stringify(saved)), exported);
            assert.ok(saved.every((item) => item.id === undefined));
          }
        });
      }
    } finally {
      if (server) await new Promise((resolve) => server.close(resolve));
      Object.assign(AppDataSource, originals);
      if (ownRepository) Object.defineProperty(slc_item_catalog, 'getRepository', ownRepository);
      else delete slc_item_catalog.getRepository;
    }
  },
);
