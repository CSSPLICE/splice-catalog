import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import express from 'express';
import { AppDataSource } from '../src/db/data-source.ts';
import { ContentInsertSubscriber } from '../src/db/ContentInsertSubscriber.ts';
import { BundleContentReconciliation } from '../src/db/entities/BundleContentReconciliation.ts';
import { ValidationJob } from '../src/db/entities/ValidationJob.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { slc_tools_catalog } from '../src/db/entities/SLCToolsCatalog.ts';
import { dataset_catalog } from '../src/db/entities/DatasetCatalog.ts';
import { OntologyClasses } from '../src/db/entities/OntologyClass.ts';
import { ReviewController } from '../src/controllers/ReviewController.ts';
import { BundleService } from '../src/services/BundleService.ts';
import { BundleRelationshipService } from '../src/services/BundleRelationshipService.ts';
import { ContentReconciliation } from '../src/services/ContentReconciliation.ts';
import { checkBundleLicense, parseBundleMetadata } from '../src/services/BundleMetadata.ts';
import { parseUploadJSON } from '../src/services/CatalogUpload.ts';
import { importLocalBundles } from '../src/scripts/importLocalBundles.ts';
import { meilisearchService } from '../src/services/MeilisearchService.ts';
import { bundlesMysql, bundlesMysqlEnabled } from './helpers/bundles-mysql.mjs';
import { contentMetadata } from './fixtures/bundles-catalog.mjs';
import viewRoutes from '../src/routes/view.ts';
import reviewRoutes from '../src/routes/review.ts';

const id = (name) => `urn:splice:test:phase4:${name}`;
const tool = {
  catalog_type: 'SLCToolsCatalog',
  platform_name: 'Phase 4 Tool',
  url: 'https://example.invalid/platform',
  description: 'Synthetic platform',
};
const fixture = (name, extra = {}) => ({
  catalog_type: 'SLCBundle',
  persistentID: id(name),
  title: name,
  platform_name: tool.platform_name,
  url: 'https://example.invalid/bundle',
  license: 'https://example.invalid/license',
  type: 'section',
  description: 'Synthetic Bundle',
  author: ['Synthetic author'],
  institution: ['Synthetic institution'],
  keywords: ['Synthetic concept'],
  features: ['prose'],
  natural_language: ['en'],
  ...extra,
});
const vocabulary = {
  platforms: new Set([tool.platform_name, 'OpenDSA']),
  keywords: new Set(['Synthetic concept']),
};
const parse = (record) => parseBundleMetadata(record, vocabulary);
const contributor = { subject: 'contributor-fixture', roles: ['contributor'] };
const admin = { subject: 'admin-fixture', roles: ['admin'] };

test('local Bundle import validates aliases, warns, rejects, and only creates absent exact IDs', { skip: !bundlesMysqlEnabled }, async (t) => {
  const { openSchema } = await bundlesMysql(t);
  const db = await openSchema(t);
  await db.runMigrations();
  await db.getRepository(slc_tools_catalog).insert({ ...tool, platform_name: 'OpenDSA' });
  const record = fixture('Local', { platform_name: 'OpenDSA', 'Programming Language': ['Java'], NaturalLanguage: ['en'] });
  for (const field of ['natural_language', 'license', 'type', 'keywords']) delete record[field];
  const explicitEmpty = { ...record, persistentID: id('local'), contains: [] };
  const invalid = { ...record, persistentID: id('invalid'), url: 'javascript:alert(1)' };
  const json = JSON.stringify([record, explicitEmpty, record, invalid]);
  const dryRun = await importLocalBundles(db, json);
  assert.deepEqual([dryRun.eligible, dryRun.rejected, dryRun.after], [2, 2, 0]);
  assert.equal(dryRun.duplicateIDs, 1);
  assert.equal(dryRun.legacyAliases, 8);
  assert.equal(dryRun.heavyWarnings, 8);
  assert.equal(dryRun.records[0].declaredMemberships, null);
  assert.equal(dryRun.records[1].declaredMemberships, 0);

  const first = await importLocalBundles(db, json, true);
  assert.deepEqual([first.committed, first.skipped, first.rejected, first.after], [2, 0, 2, 2]);
  const repeated = await importLocalBundles(db, JSON.stringify([{ ...record, title: 'Replacement' }, explicitEmpty]), true);
  assert.deepEqual([repeated.committed, repeated.skipped, repeated.rejected, repeated.after], [0, 2, 0, 2]);
  const service = new BundleService(db);
  const stored = await service.getBundle(record.persistentID);
  assert.equal(stored.bundle.title, 'Local');
  assert.equal(stored.bundle.type, null);
  assert.deepEqual(stored.bundle.programming_language, ['Java']);
  assert.deepEqual(stored.bundle.natural_language, ['en']);
  assert.deepEqual(stored.contains, []);
  assert.deepEqual(stored.appearsIn, []);
  assert.ok(await service.getBundle(explicitEmpty.persistentID));
  assert.equal(await service.getBundle(invalid.persistentID), null);
});

test('canonical metadata preserves persistent IDs, null, empty arrays, and absent fields', () => {
  const persistentID = '  URN:Test:%2f-é  ';
  const {
    patch,
    findings,
    persistentID: resultID,
  } = parse(
    fixture('canonical', {
      persistentID,
      url: 'http://example.invalid/bundle',
      license: 'http://example.invalid/license',
      programming_language: null,
      contains: [],
    }),
  );
  assert.equal(resultID, persistentID);
  assert.equal(patch.programming_language, null);
  assert.deepEqual(patch.contains, []);
  assert.deepEqual(findings, []);
  assert.equal(Object.hasOwn(parse(fixture('omitted')).patch, 'contains'), false);
  assert.ok(
    parse(fixture('empty-section', { contains: [], features: [] })).findings.some(
      ({ code, severity }) => code === 'emptySection' && severity === 'light-warning',
    ),
  );
});

test('rejects unsafe URLs, malformed fields, unknown names, and invalid platform names', () => {
  const { findings } = parse(
    fixture('invalid', {
      catalog_type: 'slcbundle',
      persistentID: 17,
      platform_name: 'phase 4 tool',
      url: 'javascript:alert(1)',
      license: 'file:///etc/passwd',
      author: 'incorrect',
      contains: null,
      owner: 'untrusted',
    }),
  );
  for (const property of [
    'catalog_type',
    'persistentID',
    'platform_name',
    'url',
    'license',
    'author',
    'contains',
    'record',
  ]) {
    assert.ok(
      findings.some((finding) => finding.property === property && finding.severity === 'error'),
      property,
    );
  }
});

test('missing recommended fields and unknown type use the workbook warning severities', () => {
  const record = fixture('warnings', { type: 'course', institution: [], author: null });
  for (const field of ['license', 'keywords', 'description', 'features']) delete record[field];
  const { patch, findings } = parse(record);
  assert.deepEqual(
    findings.filter((finding) => finding.severity === 'heavy-warning').map(({ property }) => property),
    ['license', 'keywords'],
  );
  assert.deepEqual(
    findings.filter((finding) => finding.severity === 'light-warning').map(({ property }) => property),
    ['type', 'description', 'author', 'institution'],
  );
  assert.ok(!findings.some(({ severity }) => severity === 'error'));
  assert.equal(patch.type, 'course');
  assert.deepEqual(patch.institution, []);
  assert.equal(patch.author, null);
  assert.equal(Object.hasOwn(patch, 'license'), false);
  assert.ok(
    parse(fixture('missing-type', { type: null })).findings.some(
      ({ property, code }) => property === 'type' && code === 'missing',
    ),
  );
});

test('controlled vocabularies and explicit OpenDSA aliases are validated', async () => {
  const record = fixture('languages', {
    platform_name: 'OpenDSA',
    features: ['Code Tracing Presentation'],
    contains: [id('language-content')],
    'Programming Language': ['C++'],
    NaturalLanguage: ['en', 'fr'],
  });
  delete record.natural_language;
  const converted = parse(record);
  assert.deepEqual(converted.patch.programming_language, ['C++']);
  assert.deepEqual(converted.patch.natural_language, ['en', 'fr']);
  assert.deepEqual(
    converted.findings.map(({ severity }) => severity),
    ['notice', 'notice'],
  );
  assert.ok(parse({ ...record, natural_language: ['es'] }).findings.some(({ code }) => code === 'conflictingAlias'));
  assert.ok(
    parse({ ...record, platform_name: tool.platform_name }).findings.some(({ code }) => code === 'unknownField'),
  );
  const unknown = parse(
    fixture('unknown', {
      keywords: ['bogus'],
      features: ['bogus'],
      programming_language: ['Rust'],
      natural_language: ['zz', 'en-US'],
    }),
  ).findings;
  for (const property of ['keywords', 'features']) {
    assert.ok(unknown.some((item) => item.property === property && item.severity === 'light-warning'));
  }
  for (const property of ['programming_language', 'natural_language']) {
    assert.ok(unknown.some((item) => item.property === property && item.severity === 'error'));
  }
  assert.equal((await checkBundleLicense(record.license, async () => false))[0].severity, 'heavy-warning');
});

test('malformed JSON fails parsing; single objects and arrays preserve input positions', () => {
  assert.throws(() => parseUploadJSON('{broken}'), SyntaxError);
  assert.deepEqual(parseUploadJSON('{"catalog_type":"SLCBundle"}'), [{ catalog_type: 'SLCBundle' }]);
  assert.deepEqual(parseUploadJSON('[null,42]'), [null, 42]);
});

test('Phase 4 workflow on disposable MySQL', { skip: !bundlesMysqlEnabled }, async (t) => {
  const { openSchema, migrations } = await bundlesMysql(t);
  const db = await openSchema(t);
  await db.runMigrations();
  db.subscribers.push(new ContentInsertSubscriber());
  const jobs = db.getRepository(ValidationJob);
  const bundles = new BundleService(db);
  const review = new ReviewController(db, true);
  const reconciliation = new ContentReconciliation(db);
  const pending = db.getRepository(BundleContentReconciliation);
  const rawFetch = globalThis.fetch;
  t.mock.method(meilisearchService, 'indexCatalogItems', async () => {});
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (typeof url === 'string' && url.startsWith('https://example.invalid/')) {
      assert.equal(options?.method, 'HEAD');
      return Promise.resolve(new Response(null, { status: 200 }));
    }
    return rawFetch(url, options);
  });
  await db.getRepository(OntologyClasses).insert({ label: 'Synthetic concept', class_uri: id('concept') });
  const content = (name, extra = {}) => ({
    ...contentMetadata,
    persistentID: id(name),
    iframe_url: 'https://example.invalid/content',
    description: 'Synthetic exercise description',
    author: ['Synthetic author'],
    institution: ['Synthetic institution'],
    keywords: ['Synthetic concept'],
    features: ['Exercise'],
    natural_language: ['en'],
    ...extra,
  });
  const get = (name) => bundles.getBundle(id(name));
  const wait = async (uuid) => {
    for (let count = 0; count < 300; count++) {
      const row = await jobs.findOne({ where: { id: uuid }, relations: { constraints: true } });
      if (row && row.status !== 'processing') {
        assert.equal(row.status, 'complete');
        return row;
      }
      await delay(15);
    }
    throw new Error(`Timed out waiting for job ${uuid}`);
  };
  const run = (records, actor = contributor) => wait(review.startJob(records, actor));
  const counts = ({ total, processed, saved, updated, rejected, warnings }) => [
    total,
    processed,
    saved,
    updated,
    rejected,
    warnings,
  ];

  await t.test(
    'Phase 4 migration preserves ownerless legacy jobs and findings through upgrade and rollback',
    async (t) => {
      const phase3 = migrations.filter((migration) => Number(migration.name.slice(-13)) <= 1798041600000);
      const upgrade = await openSchema(t, phase3);
      await upgrade.runMigrations();
      const uuid = '00000000-0000-4000-8000-000000000002';
      await upgrade.query('INSERT INTO validation_job (id, status, catalog_type) VALUES (?, ?, ?)', [
        uuid,
        'complete',
        'SLCItem',
      ]);
      const legacyFinding = { previous: { message: 'History', severity: 'warning' } };
      await upgrade.query(
        'INSERT INTO validation_job_constraint (job_id, persistentID, property, constraints) VALUES (?, ?, ?, ?)',
        [uuid, id('legacy'), 'description', JSON.stringify(legacyFinding)],
      );
      await upgrade.destroy();
      upgrade.setOptions({ migrations });
      await upgrade.initialize();
      assert.equal((await upgrade.runMigrations()).length, 1);
      const preserved = await upgrade.getRepository(ValidationJob).findOne({
        where: { id: uuid },
        relations: { constraints: true },
      });
      assert.equal(preserved.rejected, null);
      assert.equal(preserved.warnings, null);
      assert.equal(preserved.constraints[0].record_number, null);
      assert.equal(preserved.constraints[0].catalog_type, null);
      assert.deepEqual(preserved.constraints[0].constraints, legacyFinding);
      await upgrade.undoLastMigration();
      assert.equal(
        Number((await upgrade.query('SELECT COUNT(*) AS total FROM validation_job_constraint'))[0].total),
        1,
      );
      slc_item_catalog.useDataSource(db);
    },
  );

  let mixed;
  await t.test('shared dispatcher processes mixed catalogs and arbitrary hierarchy order', async () => {
    const item = content('mixed-shared-id', { description: '' });
    mixed = await run([
      fixture('mixed-book', { type: 'book', contains: [id('mixed-chapter')] }),
      fixture('mixed-chapter', { type: 'chapter', contains: [id('mixed-section')] }),
      fixture('mixed-section', { contains: [item.persistentID, id('mixed-content')] }),
      item,
      tool,
      { catalog_type: 'DatasetCatalog', title: 'Synthetic dataset' },
      { catalog_type: 'InvalidCatalog' },
      null,
      fixture('mixed-shared-id', { institution: [] }),
      content('mixed-content'),
    ]);
    assert.equal(mixed.catalog_type, 'mixed');
    assert.deepEqual(counts(mixed), [10, 10, 8, 0, 2, 3]);
    assert.equal((await get('mixed-book')).contains[0].target.persistentID, id('mixed-chapter'));
    assert.equal((await get('mixed-chapter')).contains[0].target.persistentID, id('mixed-section'));
    assert.equal((await get('mixed-section')).contains[0].issue, 'ambiguous');
    assert.equal((await get('mixed-section')).contains[1].target.catalog, 'SLCItem');
    assert.equal(await db.getRepository(dataset_catalog).countBy({ title: 'Synthetic dataset' }), 1);
    assert.equal(await db.getRepository(slc_tools_catalog).countBy({ platform_name: tool.platform_name }), 1);
    assert.ok(
      mixed.constraints.some(
        (row) => row.catalog_type === 'SLCItem' && row.record_number === 4 && row.persistentID === item.persistentID,
      ),
    );
    assert.ok(
      mixed.constraints.some(
        (row) => row.catalog_type === 'SLCBundle' && row.record_number === 9 && row.persistentID === item.persistentID,
      ),
    );
    assert.ok(mixed.constraints.some((row) => row.record_number === 7 && row.constraints.unsupportedCatalog));
    assert.ok(mixed.constraints.some((row) => row.record_number === 8 && row.constraints.malformedRecord));
  });

  await t.test('failed records and wrong levels produce nonblocking relationship findings', async () => {
    const job = await run([
      fixture('issues-book', { type: 'book', contains: [id('failed-chapter'), id('mixed-section')] }),
      fixture('failed-chapter', { type: 'chapter', platform_name: 'missing platform' }),
      fixture('empty-section', { features: [] }),
    ]);
    assert.deepEqual(counts(job), [3, 3, 2, 0, 1, 3]);
    assert.equal(await get('failed-chapter'), null);
    assert.deepEqual(
      (await get('issues-book')).contains.map(({ issue }) => issue),
      ['missing', 'wrong-level'],
    );
    assert.ok(job.constraints.some((row) => row.record_number === 3 && row.constraints.emptySection));
  });

  await t.test('repeated IDs reject later records even after a failure of the first occurrence', async () => {
    const job = await run([
      fixture('repeated', { url: false }),
      fixture('repeated'),
      fixture('unknown-type', { type: 'course', license: null, contains: [] }),
    ]);
    assert.deepEqual(counts(job), [3, 3, 1, 0, 2, 2]);
    assert.match(job.constraints.find((row) => row.constraints.repeatedID).constraints.repeatedID.message, /record 1/);
    assert.equal(await get('repeated'), null);
    assert.equal((await get('unknown-type')).bundle.type, 'course');
  });

  await t.test(
    'existing Content, Tools and Dataset dispatchers retain database identities and count their outcomes',
    async () => {
      const item = await db.getRepository(slc_item_catalog).findOneByOrFail({ persistentID: id('mixed-content') });
      const existingTool = await db
        .getRepository(slc_tools_catalog)
        .findOneByOrFail({ platform_name: tool.platform_name });
      const dataset = await db.getRepository(dataset_catalog).findOneByOrFail({ title: 'Synthetic dataset' });
      const status = await run(
        [
          content('mixed-content', { title: 'Changed exercise' }),
          { ...tool, id: existingTool.id, description: 'Changed platform' },
          { catalog_type: 'DatasetCatalog', id: dataset.id, title: 'Changed dataset' },
          { ...tool, url: 'bad url' },
        ],
        admin,
      );
      assert.deepEqual(counts(status), [4, 4, 0, 3, 1, 0]);
      assert.equal(
        (await db.getRepository(slc_item_catalog).findOneByOrFail({ id: item.id })).title,
        'Changed exercise',
      );
      assert.equal(
        (await db.getRepository(slc_tools_catalog).findOneByOrFail({ id: existingTool.id })).description,
        'Changed platform',
      );
      assert.equal(
        (await db.getRepository(dataset_catalog).findOneByOrFail({ id: dataset.id })).title,
        'Changed dataset',
      );
    },
  );

  await t.test('administrator updates retain identity; contributors cannot overwrite even in a mixed job', async () => {
    const original = await get('mixed-chapter');
    const omitted = fixture('mixed-chapter', { type: 'chapter', title: 'Updated chapter', description: null });
    const denied = await run([omitted, { catalog_type: 'DatasetCatalog', title: 'Mixed survivor' }]);
    assert.equal(denied.saved, 1);
    assert.equal(denied.rejected, 1);
    assert.equal((await get('mixed-chapter')).bundle.title, original.bundle.title);
    const updated = await run([omitted], admin);
    assert.equal(updated.updated, 1);
    const kept = await get('mixed-chapter');
    assert.equal(kept.bundle.id, original.bundle.id);
    assert.equal(kept.bundle.description, null);
    assert.deepEqual(kept.contains, original.contains);
    assert.equal((await run([{ ...omitted, contains: [] }], admin)).updated, 1);
    assert.deepEqual((await get('mixed-chapter')).contains, []);
  });

  await t.test('two contributors concurrently creating one ID commit exactly one Bundle', async () => {
    const pair = await Promise.all([
      run([fixture('concurrent', { title: 'First candidate' })]),
      run([fixture('concurrent', { title: 'Second candidate' })], { subject: 'second-user', roles: ['contributor'] }),
    ]);
    assert.deepEqual(pair.map(({ saved }) => saved).sort(), [0, 1]);
    assert.deepEqual(pair.map(({ rejected }) => rejected).sort(), [0, 1]);
    assert.ok(await get('concurrent'));
  });

  await t.test('a per-record rollback preserves prior metadata and memberships while other rows commit', async () => {
    const before = await get('mixed-book');
    await db.query(`CREATE TRIGGER phase4_reject_insert BEFORE INSERT ON bundle_contents FOR EACH ROW
      BEGIN
        IF NEW.target_persistent_id = '${id('inject-rollback')}' THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Synthetic write failure';
        END IF;
      END`);
    try {
      const status = await run(
        [
          fixture('mixed-book', { type: 'book', title: 'Failed edit', contains: [id('inject-rollback')] }),
          fixture('failed-section', { contains: [id('inject-rollback')] }),
          fixture('rollback-parent', { type: 'chapter', contains: [id('failed-section')] }),
          fixture('rollback-survivor'),
        ],
        admin,
      );
      assert.deepEqual(counts(status), [4, 4, 2, 0, 2, 1]);
      assert.equal((await get('mixed-book')).bundle.title, before.bundle.title);
      assert.equal((await get('mixed-book')).revision, before.revision);
      assert.equal(await get('failed-section'), null);
      assert.equal((await get('rollback-parent')).contains[0].issue, 'missing');
    } finally {
      await db.query('DROP TRIGGER phase4_reject_insert');
    }
  });

  await t.test('committed Content reconciles, including retry after a membership update fails', async () => {
    await run([fixture('late-section', { contains: [id('late-content')] })]);
    assert.equal((await get('late-section')).contains[0].issue, 'missing');
    await db.query(`CREATE TRIGGER phase4_reject_reconcile BEFORE UPDATE ON bundle_contents FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Synthetic reconciliation failure'`);
    try {
      const upload = await run([content('late-content')]);
      assert.deepEqual(counts(upload), [1, 1, 1, 0, 0, 1]);
      assert.ok(upload.constraints.some((row) => row.constraints.reconciliationPending));
      assert.equal(await pending.countBy({ persistentID: id('late-content') }), 1);
      assert.equal((await get('late-section')).contains[0].issue, 'unresolved');
    } finally {
      await db.query('DROP TRIGGER phase4_reject_reconcile');
    }
    await pending.update({ persistentID: id('late-content') }, { available_at: new Date(0) });
    assert.equal(await new ContentReconciliation(db).run(), 0);
    assert.equal(await pending.countBy({ persistentID: id('late-content') }), 0);
    assert.equal((await get('late-section')).contains[0].target.persistentID, id('late-content'));

    const repo = db.getRepository(slc_item_catalog);
    await assert.rejects(
      db.transaction(async (manager) => {
        const contentRepo = manager.getRepository(slc_item_catalog);
        await contentRepo.save(contentRepo.create(content('content-rollback')));
        throw new Error('abort Content transaction');
      }),
      /abort Content transaction/,
    );
    assert.equal(await pending.countBy({ persistentID: id('content-rollback') }), 0);
    assert.equal(await repo.existsBy({ persistentID: id('content-rollback') }), false);

    await run([fixture('deleted-target-section', { contains: [id('deleted-target')] })]);
    await repo.save(repo.create(content('deleted-target')));
    const relationships = new BundleRelationshipService(db);
    await relationships.transaction(async (manager) => {
      const contentRepo = manager.getRepository(slc_item_catalog);
      const target = await contentRepo.findOneByOrFail({ persistentID: id('deleted-target') });
      await relationships.removeIncoming(manager, 'SLCItem', [target]);
      await contentRepo.delete({ persistentID: target.persistentID });
    });
    assert.equal(await pending.countBy({ persistentID: id('deleted-target') }), 1);
    await repo.save(repo.create(content('deleted-target')));
    await reconciliation.run(id('deleted-target'));
    assert.deepEqual((await get('deleted-target-section')).contains, []);
  });

  await t.test('upload and history routes protect direct, SSE and legacy requests', async (t) => {
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', fileURLToPath(new URL('../src/views', import.meta.url)));
    app.use((req, res, next) => {
      const subject = req.get('x-test-subject');
      req.oidc = {
        isAuthenticated: () => Boolean(subject),
        user: subject ? { sub: subject, 'https://roles': [req.get('x-test-role') ?? 'contributor'] } : null,
      };
      Object.assign(res.locals, {
        user: req.oidc.user,
        isAdmin: req.get('x-test-role') === 'admin',
        showLoginButton: false,
      });
      next();
    });
    t.mock.method(AppDataSource, 'getRepository', db.getRepository.bind(db));
    app.use(viewRoutes);
    app.use(reviewRoutes);
    app.get('/fixture/review/:uuid', review.getReview);
    app.get('/fixture/review/:uuid/sse', review.streamReview);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const prevOrigin = process.env.baseURL;
    process.env.baseURL = origin;
    t.after(() => {
      if (prevOrigin === undefined) delete process.env.baseURL;
      else process.env.baseURL = prevOrigin;
    });

    const req = (path, headers, options) => rawFetch(origin + path, { headers, redirect: 'manual', ...options });
    const ownerHeaders = { 'x-test-subject': contributor.subject };
    const adminHeaders = { 'x-test-subject': admin.subject, 'x-test-role': 'admin' };
    const upload = (body, headers) => {
      const data = new FormData();
      data.append('file', new Blob([body], { type: 'application/json' }), 'fixture.json');
      return req('/upload', headers, { method: 'POST', body: data });
    };
    assert.equal((await upload('{}', { origin })).status, 401);
    assert.equal((await upload('{}', { ...ownerHeaders, origin: 'https://elsewhere.invalid' })).status, 403);
    assert.equal((await upload('invalid json', { ...ownerHeaders, origin })).status, 400);
    const disabled = await upload(JSON.stringify(fixture('live-disabled')), { ...ownerHeaders, origin });
    assert.equal(disabled.status, 303);
    const disabledJob = await wait(disabled.headers.get('location').split('/').at(-1));
    assert.equal(disabledJob.rejected, 1);
    assert.ok(disabledJob.constraints.some((row) => row.constraints.bundleWritesDisabled));
    assert.equal(await get('live-disabled'), null);
    assert.equal((await req('/approve/upload', ownerHeaders, { method: 'POST' })).status, 404);
    assert.equal((await req('/approve', ownerHeaders, { method: 'POST' })).status, 403);
    assert.equal((await req('/download-validation-results', ownerHeaders)).status, 403);

    const history = `/review/${mixed.id}`;
    for (const path of [history, history + '/sse']) {
      assert.equal((await req(path)).status, 401);
      assert.equal((await req(path, { 'x-test-subject': 'not-owner' })).status, 404);
      assert.equal((await req(path, adminHeaders)).status, 200);
    }
    assert.match(await (await req(history, ownerHeaders)).text(), /Record 9 · SLCBundle/);
    const events = await (await req(history + '/sse', ownerHeaders)).text();
    assert.match(events, /"record_number":9/);
    assert.match(events, /event: terminal/);

    const legacy = await jobs.save(jobs.create({ id: '00000000-0000-4000-8000-000000000001', status: 'complete' }));
    assert.equal((await req(`/review/${legacy.id}`, ownerHeaders)).status, 404);
    assert.equal((await req(`/review/${legacy.id}`, adminHeaders)).status, 200);

    const barrier = new EventEmitter();
    const acquired = once(barrier, 'acquired');
    const lock = new BundleRelationshipService(db).transaction(async () => {
      const release = once(barrier, 'release');
      barrier.emit('acquired');
      await release;
    });
    await acquired;
    const live = review.startJob([fixture('live-auth')], contributor);
    let stream;
    try {
      const path = `/fixture/review/${live}`;
      const stranger = { 'x-test-subject': 'not-owner' };
      assert.equal((await req(path, stranger)).status, 404);
      assert.equal((await req(path + '/sse', stranger)).status, 404);
      stream = await req(path + '/sse', ownerHeaders);
      assert.equal(stream.status, 200);
      assert.equal(stream.headers.get('cache-control'), 'no-store');
    } finally {
      barrier.emit('release');
      await lock;
    }
    const liveEvents = await stream.text();
    assert.match(liveEvents, /"status":"processing"/);
    assert.match(liveEvents, /event: terminal/);
    assert.equal((await wait(live)).saved, 1);
  });
});
