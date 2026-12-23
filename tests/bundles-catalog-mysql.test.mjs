import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { DataSource } from 'typeorm';
import { AppDataSource } from '../src/db/data-source.ts';
import { bundle_contents } from '../src/db/entities/BundleContents.ts';
import { slc_bundle_catalog } from '../src/db/entities/SLCBundleCatalog.ts';
import { slc_item_catalog } from '../src/db/entities/SLCItemCatalog.ts';
import { CreateBundlesCatalog1798041600000 } from '../src/db/migrations/1798041600000-CreateBundlesCatalog.ts';
import { bundleFixtures, bundleMetadata, contentMetadata, membershipFixtures } from './fixtures/bundles-catalog.mjs';

const enabled = process.env.BUNDLES_TEST_MYSQL === 'disposable';
const bundleMigration = CreateBundlesCatalog1798041600000;
const catalogTables = ['slc_item_catalog', 'slc_tools_catalog', 'dataset_catalog'];

function mysqlError(code) {
  return (error) => error.driverError?.code === code;
}

async function seedContent(db) {
  // Keep this fixture's catalog write local to MySQL, with no Content search listener.
  await db.createQueryBuilder().insert().into(slc_item_catalog).values(contentMetadata).callListeners(false).execute();
  return db.getRepository(slc_item_catalog).findOneByOrFail({ persistentID: contentMetadata.persistentID });
}

async function seedBundleGraph(db, content) {
  const bundles = db.getRepository(slc_bundle_catalog);
  const memberships = db.getRepository(bundle_contents);
  const entries = Object.entries(bundleFixtures);
  const saved = await bundles.save(entries.map(([, metadata]) => bundles.create(metadata)));
  const records = Object.fromEntries(entries.map(([key], index) => [key, saved[index]]));

  await memberships.insert(
    membershipFixtures.map(({ parent, position, bundle, content: isContent, declaredID, expectedCatalog }) => {
      const child = bundle ? records[bundle] : null;
      return {
        parent_bundle_id: records[parent].id,
        position,
        target_persistent_id: child?.persistentID ?? (isContent ? content.persistentID : declaredID),
        expected_target_catalog: child?.catalog_type ?? (isContent ? content.catalog_type : (expectedCatalog ?? null)),
        resolved_content_id: isContent ? content.id : null,
        resolved_bundle_id: child?.id ?? null,
      };
    }),
  );
  return records;
}

async function catalogSnapshot(db) {
  return Promise.all(
    catalogTables.map(async (table) => ({
      rows: await db.query(`SELECT * FROM \`${table}\` ORDER BY id`),
      definition: await db.query(`SHOW CREATE TABLE \`${table}\``),
    })),
  );
}

test(
  'Bundles catalog migrations and relationships in disposable MySQL',
  { skip: !enabled, timeout: 120_000 },
  async (t) => {
    const port = Number(process.env.BUNDLES_TEST_MYSQL_PORT);
    assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535 && port !== 3306, 'Use a dedicated MySQL port');
    const connection = {
      host: '127.0.0.1',
      port,
      user: 'root',
      password: process.env.BUNDLES_TEST_MYSQL_PASSWORD ?? '',
    };
    const admin = await mysql.createConnection(connection);
    t.after(() => admin.end());
    const [[{ version }]] = await admin.query('SELECT VERSION() AS version');
    assert.match(version, /^8\./);
    t.diagnostic(`MySQL ${version}`);

    const migrationDir = new URL('../src/db/migrations/', import.meta.url);
    const files = (await readdir(migrationDir)).filter((file) => file.endsWith('.ts'));
    const migrations = (await Promise.all(files.map((file) => import(new URL(file, migrationDir))))).flatMap(
      Object.values,
    );
    assert.ok(migrations.includes(bundleMigration));
    const baseline = migrations.filter((migration) => migration !== bundleMigration);

    async function openSchema(testContext, schemaMigrations) {
      const database = `splice_bundles_${randomBytes(8).toString('hex')}`;
      await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
      const db = new DataSource({
        type: 'mysql',
        ...connection,
        username: connection.user,
        database,
        charset: 'utf8mb4',
        entities: AppDataSource.options.entities,
        migrations: schemaMigrations,
        synchronize: false,
      });
      testContext.after(async () => {
        try {
          if (db.isInitialized) await db.destroy();
        } finally {
          await admin.query(`DROP DATABASE \`${database}\``);
        }
      });
      await db.initialize();
      return db;
    }

    await t.test('migrates a fresh schema and enforces Bundle storage rules', async (t) => {
      const db = await openSchema(t, migrations);
      const applied = await db.runMigrations();
      assert.equal(applied.length, migrations.length);
      assert.equal(applied.at(-1).name, bundleMigration.name);
      const bundles = db.getRepository(slc_bundle_catalog);
      const memberships = db.getRepository(bundle_contents);
      assert.equal(await bundles.count(), 0);
      assert.equal(await memberships.count(), 0);

      const content = await seedContent(db);
      const records = await seedBundleGraph(db, content);
      const children = (parent) => memberships.findBy({ parent_bundle_id: records[parent].id });
      const orderedChildren = (parent) =>
        memberships.find({ where: { parent_bundle_id: records[parent].id }, order: { position: 'ASC' } });

      await t.test('persistent IDs are unique, case sensitive, and preserved exactly', async () => {
        await assert.rejects(bundles.insert(bundleFixtures.book), mysqlError('ER_DUP_ENTRY'));
        const ids = ['urn:test:Part', 'urn:test:part', 'urn:test:Part ', 'urn:test:café', 'urn:test:cafe\u0301'];
        await bundles.insert(ids.map((persistentID) => ({ ...bundleMetadata, persistentID })));
        for (const persistentID of ids) {
          const record = await bundles.findOneByOrFail({ persistentID });
          assert.equal(record.persistentID, persistentID);
        }
        assert.equal(await bundles.findOneBy({ persistentID: 'urn:test:PART' }), null);
        const maxID = 'a'.repeat(254) + ' ';
        await bundles.insert({ ...bundleMetadata, persistentID: maxID });
        assert.equal((await bundles.findOneByOrFail({ persistentID: maxID })).persistentID, maxID);
        await assert.rejects(
          bundles.insert({ ...bundleMetadata, persistentID: maxID + '  ' }),
          mysqlError('ER_CHECK_CONSTRAINT_VIOLATED'),
        );
      });

      await t.test('JSON arrays round trip with empty, null, Unicode and comma-containing values', async () => {
        const metadata = {
          ...bundleMetadata,
          persistentID: 'urn:test:bundle:json',
          author: ['García, Ada', '薫'],
          institution: ['Example Institute'],
          keywords: ['trees', 'graphs, networks', 'trees'],
          features: [],
          programming_language: ['Java', 'N/A'],
          natural_language: ['en', 'fr'],
        };
        await bundles.insert(metadata);
        const stored = await bundles.findOneByOrFail({ persistentID: metadata.persistentID });
        for (const [field, value] of Object.entries(metadata)) assert.deepEqual(stored[field], value, field);
        assert.equal(stored.license, null);
        assert.equal(stored.description, null);
        const unclassified = await bundles.findOneByOrFail({ id: records.unclassified.id });
        assert.equal(unclassified.features, null);
      });

      await t.test(
        'omitted and unrecognized Bundle types persist and a prose section can have no children',
        async () => {
          await bundles.insert([
            { ...bundleMetadata, persistentID: 'urn:test:bundle:no-type' },
            { ...bundleMetadata, persistentID: 'urn:test:bundle:unknown-type', type: 'Provider value' },
          ]);
          assert.equal((await bundles.findOneByOrFail({ persistentID: 'urn:test:bundle:no-type' })).type, null);
          assert.equal(
            (await bundles.findOneByOrFail({ persistentID: 'urn:test:bundle:unknown-type' })).type,
            'Provider value',
          );
          assert.deepEqual((await bundles.findOneByOrFail({ id: records.prose.id })).features, ['prose']);
          assert.deepEqual(await children('prose'), []);
        },
      );

      await t.test('orders memberships by position and allows shared Content and Bundle targets', async () => {
        const bookChildren = await orderedChildren('book');
        assert.deepEqual(
          bookChildren.map((row) => row.position),
          [0, 2],
        );
        assert.deepEqual(
          bookChildren.map((row) => row.resolved_bundle_id),
          [records.chapter.id, records.otherChapter.id],
        );
        assert.equal(await memberships.countBy({ resolved_bundle_id: records.chapter.id }), 2);
        assert.equal(await memberships.countBy({ resolved_content_id: content.id }), 2);
        const [resolved] = await memberships.find({
          where: { parent_bundle_id: records.section.id, position: 0 },
          relations: { parent: true, resolvedContent: true },
        });
        assert.equal(resolved.parent.persistentID, records.section.persistentID);
        assert.equal(resolved.resolvedContent.persistentID, content.persistentID);
        await assert.rejects(
          memberships.insert({
            parent_bundle_id: records.book.id,
            position: 0,
            target_persistent_id: 'urn:test:duplicate-position',
          }),
          mysqlError('ER_DUP_ENTRY'),
        );
      });

      await t.test('preserves unresolved declarations and compares declared IDs exactly', async () => {
        const [resolved, missing] = await orderedChildren('section');
        assert.equal(resolved.resolved_content_id, content.id);
        assert.equal(missing.target_persistent_id, 'urn:test:content:missing');
        assert.equal(missing.expected_target_catalog, 'SLCItem');
        assert.equal(missing.resolved_content_id, null);
        assert.equal(missing.resolved_bundle_id, null);
        assert.equal(await memberships.countBy({ target_persistent_id: 'urn:test:content:Missing' }), 0);
        assert.equal(await memberships.countBy({ target_persistent_id: missing.target_persistent_id + ' ' }), 0);
        const unclassified = await memberships.findOneByOrFail({ parent_bundle_id: records.unclassified.id });
        assert.equal(unclassified.expected_target_catalog, null);
        await assert.rejects(
          memberships.insert({
            parent_bundle_id: records.section.id,
            position: 3,
            target_persistent_id: 'x'.repeat(255) + '  ',
          }),
          mysqlError('ER_CHECK_CONSTRAINT_VIOLATED'),
        );
      });

      await t.test('rejects missing parent, Content target, and Bundle target keys', async () => {
        const membership = {
          parent_bundle_id: records.book.id,
          position: 99,
          target_persistent_id: 'urn:test:missing-fk',
        };
        for (const invalid of [
          { parent_bundle_id: 1_000_000 },
          { resolved_content_id: 1_000_000 },
          { resolved_bundle_id: 1_000_000 },
        ]) {
          await assert.rejects(memberships.insert({ ...membership, ...invalid }), mysqlError('ER_NO_REFERENCED_ROW_2'));
        }
        assert.equal(await memberships.countBy({ position: 99 }), 0);
      });

      await t.test(
        'Content child deletion cascades incoming rows but preserves parents and missing declarations',
        async () => {
          await db.query('DELETE FROM slc_item_catalog WHERE id = ?', [content.id]);
          assert.equal(await memberships.countBy({ target_persistent_id: content.persistentID }), 0);
          assert.equal(await bundles.countBy({ id: records.section.id }), 1);
          assert.equal(await bundles.countBy({ id: records.otherSection.id }), 1);
          assert.equal((await orderedChildren('section'))[0].target_persistent_id, 'urn:test:content:missing');
          await seedContent(db);
          assert.equal(await memberships.countBy({ target_persistent_id: content.persistentID }), 0);
        },
      );

      await t.test(
        'Bundle child deletion removes incoming and outgoing rows without deleting child records',
        async () => {
          await bundles.delete(records.chapter.id);
          assert.equal(await memberships.countBy({ target_persistent_id: records.chapter.persistentID }), 0);
          assert.deepEqual(await children('chapter'), []);
          assert.equal(await bundles.countBy({ id: records.book.id }), 1);
          assert.equal(await bundles.countBy({ id: records.otherBook.id }), 1);
          assert.equal(await bundles.countBy({ id: records.section.id }), 1);
          assert.equal(await bundles.countBy({ id: records.prose.id }), 1);
          assert.equal(await memberships.countBy({ resolved_bundle_id: records.section.id }), 1);
        },
      );
    });

    await t.test(
      'upgrades and rolls back a populated baseline without changing existing catalog rows or schema',
      async (t) => {
        const db = await openSchema(t, baseline);
        await db.runMigrations();
        const content = await seedContent(db);
        await db.query('INSERT INTO slc_tools_catalog (catalog_type, platform_name, url) VALUES (?, ?, ?)', [
          'SLCToolsCatalog',
          'Synthetic platform',
          'https://example.invalid/tool',
        ]);
        await db.query('INSERT INTO dataset_catalog (title, keywords) VALUES (?, ?)', [
          'Existing Dataset',
          'legacy, values',
        ]);
        const before = await catalogSnapshot(db);

        await db.destroy();
        db.setOptions({ migrations });
        await db.initialize();
        assert.deepEqual(
          (await db.runMigrations()).map(({ name }) => name),
          [bundleMigration.name],
        );
        assert.deepEqual(await catalogSnapshot(db), before);
        await seedBundleGraph(db, content);

        await db.undoLastMigration();
        const runner = db.createQueryRunner();
        try {
          assert.equal(await runner.hasTable('bundle_contents'), false);
          assert.equal(await runner.hasTable('slc_bundle_catalog'), false);
        } finally {
          await runner.release();
        }
        assert.deepEqual(await catalogSnapshot(db), before);
        assert.deepEqual(
          (await db.runMigrations()).map(({ name }) => name),
          [bundleMigration.name],
        );
      },
    );

    await t.test('a failed membership CREATE rolls back only the new Bundle table', async (t) => {
      const db = await openSchema(t, migrations);
      // A pre-existing table with the proposed name forces the second CREATE to fail.
      await db.query('CREATE TABLE bundle_contents (marker INT)');
      await db.query('INSERT INTO bundle_contents VALUES (17)');
      await assert.rejects(db.runMigrations(), mysqlError('ER_TABLE_EXISTS_ERROR'));
      const runner = db.createQueryRunner();
      try {
        assert.equal(await runner.hasTable('slc_bundle_catalog'), false);
        assert.deepEqual(await runner.query('SELECT marker FROM bundle_contents'), [{ marker: 17 }]);
      } finally {
        await runner.release();
      }
    });
  },
);
