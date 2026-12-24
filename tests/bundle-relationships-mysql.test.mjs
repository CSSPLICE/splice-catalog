import 'reflect-metadata';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import express from 'express';
import { AppDataSource } from '../src/db/data-source.ts';
import { bundle_contents } from '../src/db/entities/BundleContents.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { slc_bundle_catalog } from '../src/db/entities/SLCBundleCatalog.ts';
import catalogRoutes from '../src/routes/catalog.ts';
import { BundleService } from '../src/services/BundleService.ts';
import { BundleRelationshipService, bundleRelationships } from '../src/services/BundleRelationshipService.ts';
import { meilisearchService } from '../src/services/MeilisearchService.ts';
import { bundleMetadata, contentMetadata } from './fixtures/bundles-catalog.mjs';
import { bundlesMysql, bundlesMysqlEnabled, seedBundleTestContent } from './helpers/bundles-mysql.mjs';

const administrator = { subject: 'admin-fixture', roles: ['admin'] };
const contributor = { subject: 'contributor-fixture', roles: ['contributor'] };
const metadata = { title: bundleMetadata.title, platform_name: bundleMetadata.platform_name, url: bundleMetadata.url };
const pid = (name) => `urn:test:phase3:${name}`;
const hasStatus = (status) => (error) => error.status === status;
const declared = (result) => result.contains.map(({ persistentID }) => persistentID);
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test(
  'Bundle relationship services and Content deletion against disposable MySQL',
  {
    skip: !bundlesMysqlEnabled,
    timeout: 120_000,
  },
  async (t) => {
    const { admin, openSchema } = await bundlesMysql(t);
    const db = await openSchema(t);
    await db.runMigrations();
    const relationships = new BundleRelationshipService(db);
    const bundles = new BundleService(db, relationships);
    const memberRepo = db.getRepository(bundle_contents);
    const contentRepo = db.getRepository(slc_item_catalog);
    const sourceOriginal = Object.fromEntries(
      ['getRepository', 'createQueryRunner', 'transaction'].map((key) => [key, AppDataSource[key]]),
    );
    const managerRepo = AppDataSource.manager.getRepository;
    const originalBase = process.env.baseURL;
    const searchOriginal = Object.fromEntries(
      ['deleteItem', 'deleteDocument', 'deleteDocuments', 'indexCatalogItems'].map((method) => [
        method,
        meilisearchService[method],
      ]),
    );
    const indexCalls = [];

    AppDataSource.getRepository = db.getRepository.bind(db);
    AppDataSource.manager.getRepository = db.getRepository.bind(db);
    AppDataSource.createQueryRunner = db.createQueryRunner.bind(db);
    AppDataSource.transaction = db.transaction.bind(db);
    meilisearchService.deleteItem = async () =>
      assert.fail('The entity listener must stay suppressed during SQL deletion');
    meilisearchService.indexCatalogItems = async () => ({ taskUid: 1 });
    const indexDelete = async (ids, wait) => {
      assert.equal(wait, true);
      const targets = Array.isArray(ids) ? ids : [ids];
      for (const id of targets) {
        assert.equal(await contentRepo.findOneBy({ id }), null, 'explicit search cleanup follows SQL commit');
        assert.equal(await memberRepo.countBy({ resolved_content_id: id }), 0);
      }
      indexCalls.push(...targets);
      return { taskUid: 1 };
    };
    meilisearchService.deleteDocument = indexDelete;
    meilisearchService.deleteDocuments = indexDelete;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const role = req.get('x-test-role');
      req.oidc = { isAuthenticated: () => !!role, user: { sub: 'fixture-admin', 'https://roles': role ? [role] : [] } };
      next();
    });
    app.use('/catalog', catalogRoutes);
    const server = app.listen(0, '127.0.0.1');
    t.after(async () => {
      Object.assign(AppDataSource, sourceOriginal);
      AppDataSource.manager.getRepository = managerRepo;
      Object.assign(meilisearchService, searchOriginal);
      if (originalBase === undefined) delete process.env.baseURL;
      else process.env.baseURL = originalBase;
      await new Promise((resolve) => server.close(resolve));
    });
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    process.env.baseURL = base;

    const post = (path, body = {}, headers = {}) =>
      fetch(base + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          'X-SPLICE-CSRF': '1',
          'x-test-role': 'admin',
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const makeBundle = (name, type, contains) =>
      bundles.upsert(contributor, pid(name), { ...metadata, title: name, type, ...(contains ? { contains } : {}) });
    const makeContent = (name, features = []) =>
      seedBundleTestContent(db, { ...contentMetadata, persistentID: pid(name), title: name, features });
    const get = (name) => bundles.getBundle(pid(name));

    await t.test('resolves the full hierarchy, preserves order and reads only immediate parents', async () => {
      const item = await makeContent('hierarchy-item');
      await makeBundle('section-a', 'section', [item.persistentID]);
      await makeBundle('section-b', 'section', [item.persistentID]);
      await makeBundle('chapter', 'chapter', [pid('section-b'), pid('section-a')]);
      await makeBundle('book-a', 'book', [pid('chapter')]);
      await makeBundle('book-b', 'book', [pid('chapter')]);
      assert.deepEqual(
        (await get('book-a')).contains.map((row) => row.target.catalog),
        ['SLCBundle'],
      );
      assert.deepEqual(declared(await get('chapter')), [pid('section-b'), pid('section-a')]);
      assert.deepEqual(
        (await get('chapter')).appearsIn.map(({ title }) => title),
        ['book-a', 'book-b'],
      );
      assert.deepEqual(
        (await get('section-a')).appearsIn.map(({ title }) => title),
        ['chapter'],
      );
      assert.deepEqual(
        (await bundles.getAppearsIn('SLCItem', item.persistentID)).map(({ title }) => title),
        ['section-a', 'section-b'],
      );
      for (const row of await memberRepo.find()) {
        assert.notEqual(row.resolved_content_id === null, row.resolved_bundle_id === null);
      }
      const count = await contentRepo.count();
      const prose = await bundles.upsert(contributor, pid('prose'), {
        ...metadata,
        type: 'section',
        features: ['prose'],
      });
      assert.deepEqual(prose.contains, []);
      assert.equal(await contentRepo.count(), count);
    });

    await t.test('keeps missing and wrong-level declarations and resolves targets when available', async () => {
      await makeBundle('waiting-book', 'book', [pid('late-chapter'), pid('section-a'), pid('waiting-book')]);
      assert.deepEqual(
        (await get('waiting-book')).contains.map(({ issue }) => issue),
        ['missing', 'wrong-level', 'self-reference'],
      );
      await makeBundle('late-chapter', 'chapter');
      assert.deepEqual(
        (await get('waiting-book')).contains.map(({ issue }) => issue),
        [null, 'wrong-level', 'self-reference'],
      );
      await makeBundle('waiting-section', 'section', [pid('late-content'), pid('late-content '), pid('Late-content')]);
      await makeContent('late-content');
      await bundles.reconcileTarget(administrator, pid('late-content '));
      await bundles.reconcileTarget(administrator, pid('Late-content'));
      await bundles.reconcileTarget(administrator, pid('late-content'));
      assert.deepEqual(
        (await get('waiting-section')).contains.map(({ issue }) => issue),
        [null, 'missing', 'missing'],
      );
      const unknown = await makeBundle('unknown-type', 'bundle from provider', [pid('late-chapter')]);
      assert.equal(unknown.bundle.type, 'bundle from provider');
      assert.equal(unknown.contains[0].issue, 'unknown-parent-type');
      const independent = await bundles.upsert(contributor, pid('independent'), metadata);
      assert.deepEqual(independent.contains, []);
    });

    await t.test('never navigates ambiguous or inconsistent legacy rows', async () => {
      const item = await makeContent('same-in-both');
      await makeBundle('same-in-both', 'chapter');
      const parent = await makeBundle('ambiguous-parent', 'section', [item.persistentID, pid('hierarchy-item')]);
      assert.equal(parent.contains[0].issue, 'ambiguous');
      assert.equal(parent.contains[0].target, null);
      const stray = await get('chapter');
      await memberRepo.update(
        { parent_bundle_id: parent.bundle.id, position: 1 },
        { resolved_bundle_id: stray.bundle.id },
      );
      assert.equal((await get('ambiguous-parent')).contains[1].target, null);
      await bundles.reconcileTarget(administrator, pid('hierarchy-item'));
      assert.equal((await get('ambiguous-parent')).contains[1].target.catalog, 'SLCItem');
      assert.equal((await post(`/catalog/${item.id}`)).status, 200);
      assert.equal((await get('ambiguous-parent')).contains[0].persistentID, item.persistentID);
      assert.equal((await get('same-in-both')).bundle.type, 'chapter');
    });

    await t.test('replaces, reorders, adds, and removes memberships while preserving record identity', async () => {
      const original = await makeBundle('edit-book', 'book', [pid('chapter'), pid('late-chapter')]);
      const reordered = await bundles.reorderMemberships(administrator, pid('edit-book'), original.revision, [1, 0]);
      assert.deepEqual(declared(reordered), [pid('late-chapter'), pid('chapter')]);
      await assert.rejects(
        bundles.removeMembership(administrator, pid('edit-book'), original.revision, 0),
        hasStatus(409),
      );
      const added = await bundles.addMembership(
        administrator,
        pid('edit-book'),
        reordered.revision,
        pid('new-chapter'),
      );
      const removed = await bundles.removeMembership(administrator, pid('edit-book'), added.revision, 1);
      assert.deepEqual(declared(removed), [pid('late-chapter'), pid('new-chapter')]);
      const replacement = await bundles.replaceMemberships(administrator, pid('edit-book'), removed.revision, [
        pid('chapter'),
      ]);
      const updated = await bundles.upsert(administrator, pid('edit-book'), { title: 'Updated book' });
      assert.deepEqual(declared(updated), declared(replacement));
      assert.equal(updated.bundle.id, original.bundle.id);
      assert.equal(updated.bundle.persistentID, original.bundle.persistentID);
      assert.deepEqual((await bundles.upsert(administrator, pid('edit-book'), { contains: [] })).contains, []);
    });

    await t.test('revalidates incoming and outgoing links when a Bundle changes level', async () => {
      await makeBundle('change-book', 'book', [pid('change-chapter')]);
      await makeBundle('change-chapter', 'chapter', [pid('section-a')]);
      assert.equal((await get('change-book')).contains[0].target.catalog, 'SLCBundle');
      const changed = await bundles.upsert(administrator, pid('change-chapter'), { type: 'section' });
      assert.equal(changed.contains[0].issue, 'wrong-level');
      assert.equal((await get('change-book')).contains[0].issue, 'wrong-level');
      assert.deepEqual((await get('change-chapter')).appearsIn, []);
      await bundles.upsert(administrator, pid('change-chapter'), { type: 'chapter' });
      assert.equal((await get('change-book')).contains[0].issue, null);
      assert.equal((await get('change-chapter')).contains[0].issue, null);
    });

    await t.test(
      'deletes shared Bundle children and unambiguous wrong-level entries, preserving other resources',
      async () => {
        await makeBundle('delete-section', 'section');
        await makeBundle('delete-chapter', 'chapter', [pid('delete-section')]);
        await makeBundle('unrelated-chapter', 'chapter', [pid('delete-section')]);
        await makeBundle('delete-from-book-a', 'book', [pid('delete-chapter')]);
        await makeBundle('delete-from-book-b', 'book', [
          pid('delete-chapter'),
          pid('unrelated-chapter'),
          pid('delete-section'),
        ]);
        await makeBundle('wrong-catalog-section', 'section', [pid('delete-section')]);
        await bundles.deleteBundle(administrator, pid('delete-chapter'));
        assert.deepEqual(declared(await get('delete-from-book-a')), []);
        assert.deepEqual(declared(await get('delete-from-book-b')), [pid('unrelated-chapter'), pid('delete-section')]);
        assert.deepEqual(
          (await get('delete-section')).appearsIn.map(({ title }) => title),
          ['unrelated-chapter'],
        );
        await makeBundle('delete-chapter', 'chapter');
        assert.deepEqual((await get('delete-chapter')).appearsIn, []);
        await bundles.deleteBundle(administrator, pid('delete-section'));
        assert.deepEqual(declared(await get('delete-from-book-b')), [pid('unrelated-chapter')]);
        assert.deepEqual((await get('unrelated-chapter')).contains, []);
        assert.deepEqual((await get('wrong-catalog-section')).contains, []);
      },
    );

    await t.test('rolls back unresolved cleanup when individual Content deletion is blocked', async () => {
      await makeBundle('rollback-unresolved', 'section', [pid('blocked-content')]);
      const item = await makeContent('blocked-content');
      await makeBundle('rollback-resolved', 'section', [item.persistentID]);
      await db.query('INSERT INTO validation_results (user, itemPersistentID) VALUES (?, ?)', [
        'fixture',
        item.persistentID,
      ]);
      const before = indexCalls.length;
      assert.equal((await post(`/catalog/${item.id}`)).status, 500);
      assert.equal(await memberRepo.countBy({ target_persistent_id: item.persistentID }), 2);
      assert.equal(indexCalls.length, before);
      await db.query('DELETE FROM validation_results WHERE itemPersistentID = ?', [item.persistentID]);
      assert.equal((await post(`/catalog/${item.id}`)).status, 200);
      assert.equal(await memberRepo.countBy({ target_persistent_id: item.persistentID }), 0);
      await makeContent('blocked-content');
      await bundles.reconcileTarget(administrator, item.persistentID);
      assert.equal(await memberRepo.countBy({ target_persistent_id: item.persistentID }), 0);
    });

    await t.test('a failed membership insert rolls back the Bundle patch and membership replacement', async () => {
      const parent = await makeBundle('rollback-book', 'book', [pid('existing-declaration')]);
      await db.query(`CREATE TRIGGER bundle_test_reject_membership BEFORE INSERT ON bundle_contents FOR EACH ROW
      BEGIN
        IF NEW.target_persistent_id = 'urn:test:phase3:rejected-target' THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Fixture rejects membership';
        END IF;
      END`);
      try {
        await assert.rejects(
          bundles.upsert(administrator, parent.bundle.persistentID, {
            title: 'Not committed',
            contains: [pid('rejected-target')],
          }),
          /Fixture rejects membership/,
        );
        const unchanged = await get('rollback-book');
        assert.equal(unchanged.bundle.title, parent.bundle.title);
        assert.equal(unchanged.revision, parent.revision);
        assert.deepEqual(declared(unchanged), [pid('existing-declaration')]);
      } finally {
        await db.query('DROP TRIGGER bundle_test_reject_membership');
      }
    });

    for (const scope of ['selected', 'matching', 'catalog']) {
      await t.test(`cleans memberships in the ${scope} Content deletion flow`, async () => {
        await makeBundle(`bulk-waiting-${scope}`, 'section', [pid(`bulk-content-${scope}`)]);
        const item = await makeContent(`bulk-content-${scope}`, ['bundle-match']);
        await makeBundle(`bulk-resolved-${scope}`, 'section', [item.persistentID]);
        const preview = await post('/catalog/bulk-delete/preview', {
          scope,
          ...(scope === 'selected' ? { ids: [item.id] } : {}),
          ...(scope === 'matching' ? { criteria: { features: ['bundle-match'] } } : {}),
        });
        assert.equal(preview.status, 200);
        const plan = await preview.json();
        assert.ok(plan.confirmationToken);
        const execute = await post('/catalog/bulk-delete/execute', {
          confirmationToken: plan.confirmationToken,
          ...(scope === 'catalog' ? { acknowledgement: 'DELETE SLC ITEM CATALOG' } : {}),
        });
        assert.equal(execute.status, 200, JSON.stringify(await execute.json()));
        assert.equal(await memberRepo.countBy({ target_persistent_id: item.persistentID }), 0);
        assert.ok(indexCalls.includes(item.id));
      });
    }

    async function concurrent(firstService, first, second) {
      const held = deferred(),
        release = deferred();
      const original = firstService.transaction;
      firstService.transaction = (work) =>
        original.call(firstService, async (manager) => {
          const result = await work(manager);
          held.resolve();
          await release.promise;
          return result;
        });
      const active = first();
      let outcomes;
      try {
        await Promise.race([
          held.promise,
          active.then(() => assert.fail('First transaction did not hold the graph lock')),
        ]);
        outcomes = Promise.allSettled([active, second()]);
        for (let attempt = 0; attempt < 100; attempt++) {
          const [[{ count }]] = await admin.query(
            "SELECT COUNT(*) AS count FROM performance_schema.metadata_locks WHERE OBJECT_TYPE = 'USER LEVEL LOCK' AND LOCK_STATUS = 'PENDING' AND OBJECT_NAME = CONCAT('splice-bundles:', LEFT(SHA2(?, 256), 48))",
            [db.options.database],
          );
          if (count > 0) break;
          if (attempt === 99) assert.fail('Expected the competing connection to wait on the MySQL lock');
          await delay(20);
        }
      } finally {
        release.resolve();
        firstService.transaction = original;
        await Promise.allSettled([active, ...(outcomes ? [outcomes] : [])]);
      }
      return outcomes;
    }

    await t.test('attach commits before a waiting Content delete, which removes the new membership', async () => {
      const item = await makeContent('attach-first-item');
      const parent = await makeBundle('attach-first-section', 'section');
      const results = await concurrent(
        relationships,
        () => bundles.addMembership(administrator, parent.bundle.persistentID, parent.revision, item.persistentID),
        () => post(`/catalog/${item.id}`),
      );
      assert.deepEqual(
        results.map(({ status }) => status),
        ['fulfilled', 'fulfilled'],
      );
      assert.equal(results[1].value.status, 200);
      assert.deepEqual((await get('attach-first-section')).contains, []);
    });

    await t.test(
      'Content delete commits before a waiting attach, which rejects the stale membership revision',
      async () => {
        const item = await makeContent('delete-first-item');
        const parent = await makeBundle('delete-first-section', 'section', [item.persistentID]);
        const results = await concurrent(
          bundleRelationships,
          () => post(`/catalog/${item.id}`),
          () => bundles.addMembership(administrator, parent.bundle.persistentID, parent.revision, item.persistentID),
        );
        assert.equal(results[0].value.status, 200);
        assert.equal(results[1].status, 'rejected');
        assert.equal(results[1].reason.status, 409);
        assert.deepEqual((await get('delete-first-section')).contains, []);
      },
    );

    await t.test('serializes repeated identity writes and protects concurrent reorders', async () => {
      const target = pid('concurrent-book');
      const writes = await Promise.all([
        bundles.upsert(administrator, target, { ...metadata, type: 'book', contains: [pid('a'), pid('b'), pid('c')] }),
        bundles.upsert(administrator, target, { ...metadata, description: 'Concurrent write' }),
      ]);
      assert.equal(writes[0].bundle.id, writes[1].bundle.id);
      const current = await get('concurrent-book');
      assert.deepEqual(declared(current), [pid('a'), pid('b'), pid('c')]);
      const edits = await Promise.allSettled([
        bundles.reorderMemberships(administrator, target, current.revision, [2, 1, 0]),
        bundles.reorderMemberships(administrator, target, current.revision, [1, 2, 0]),
      ]);
      assert.equal(edits.filter(({ status }) => status === 'fulfilled').length, 1);
      assert.equal(edits.find(({ status }) => status === 'rejected').reason.status, 409);
    });

    await t.test('authorizes service actions and protects the legacy repository selector', async () => {
      const target = pid('auth-section');
      await assert.rejects(bundles.upsert(null, target, metadata), hasStatus(401));
      await assert.rejects(bundles.upsert({ subject: 'viewer', roles: [] }, target, metadata), hasStatus(403));
      const created = await bundles.upsert(contributor, target, { ...metadata, type: 'section' });
      await assert.rejects(bundles.upsert(contributor, target, { title: 'Unauthorized update' }), hasStatus(403));
      await assert.rejects(bundles.deleteBundle(contributor, target), hasStatus(403));
      await assert.rejects(bundles.addMembership(contributor, target, created.revision, pid('other')), hasStatus(403));
      await assert.rejects(bundles.reconcileTarget(contributor, target), hasStatus(403));
      await assert.rejects(bundles.upsert(administrator, target, { persistentID: pid('new-id') }), hasStatus(400));
      await assert.rejects(bundles.upsert(administrator, target, { id: 1000 }), hasStatus(400));
      assert.equal(
        (await post('/catalog/', { catalog_type: 'SLCItem' }, { 'x-test-role': 'contributor' })).status,
        403,
      );
      assert.equal(
        (await post('/catalog/', { catalog_type: 'SLCItem' }, { Origin: 'https://example.invalid' })).status,
        403,
      );
      const before = await db.getRepository(slc_bundle_catalog).count();
      for (const catalog_type of ['SLCBundle', 'slc_bundle_catalog', 'bundle_contents']) {
        assert.equal((await post('/catalog/', { catalog_type })).status, 400);
      }
      assert.equal(await db.getRepository(slc_bundle_catalog).count(), before);
      assert.equal((await get('auth-section')).bundle.persistentID, target);
      const supported = await post('/catalog/', {
        ...contentMetadata,
        catalog_type: 'SLCItemCatalog',
        id: 999_999,
        persistentID: pid('legacy-content'),
        iframe_url: 'https://example.invalid/fixture',
        description: 'Synthetic legacy Content record',
        author: ['Fixture author'],
        institution: ['Fixture institution'],
        keywords: ['fixture'],
        features: ['fixture'],
        natural_language: ['en'],
      });
      assert.equal(supported.status, 201, JSON.stringify(await supported.clone().json()));
      assert.notEqual((await contentRepo.findOneByOrFail({ persistentID: pid('legacy-content') })).id, 999_999);
    });
  },
);
