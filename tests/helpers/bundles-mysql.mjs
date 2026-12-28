import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { DataSource } from 'typeorm';
import { AppDataSource } from '../../src/db/data-source.ts';
import { slc_item_catalog } from '../../src/db/entities/SLCItemCatalog.ts';
import { contentMetadata } from '../fixtures/bundles-catalog.mjs';
import { startDisposableMysqlContainer } from './disposable-mysql-container.mjs';

export const bundlesMysqlEnabled = process.env.BUNDLES_TEST_MYSQL === 'disposable';
export const bundlesMysqlManaged = process.env.BUNDLES_TEST_MYSQL_MANAGED === '1';

export async function bundlesMysql(t) {
  let container;
  let admin;
  const rootSchemas = [];
  t.after(async () => {
    try {
      try {
        for (const close of rootSchemas) await close();
      } finally {
        await admin?.end();
      }
    } finally {
      await container?.stop();
    }
  });
  if (bundlesMysqlManaged) {
    const publishPort = process.env.BUNDLES_TEST_MYSQL_PORT
      ? Number(process.env.BUNDLES_TEST_MYSQL_PORT)
      : undefined;
    if (publishPort !== undefined && (!Number.isInteger(publishPort) || publishPort === 3306))
      throw new Error('BUNDLES_TEST_MYSQL_MANAGED requires an unused non-3306 port or no fixed port');
    container = await startDisposableMysqlContainer({
      namePrefix: process.env.BUNDLES_TEST_MYSQL_CONTAINER_PREFIX || 'splice-bundles-test-mysql',
      password: process.env.BUNDLES_TEST_MYSQL_PASSWORD || 'local-test-only',
      publishPort,
    });
    process.env.BUNDLES_TEST_MYSQL_PORT = String(container.port);
    process.env.BUNDLES_TEST_MYSQL_PASSWORD = container.password;
    t.diagnostic?.(`Managed disposable MySQL ${container.name} on 127.0.0.1:${container.port}`);
  }
  const port = Number(process.env.BUNDLES_TEST_MYSQL_PORT);
  assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535 && port !== 3306, 'Use a dedicated MySQL port');
  const connection = {
    host: '127.0.0.1',
    port,
    user: 'root',
    password: process.env.BUNDLES_TEST_MYSQL_PASSWORD ?? '',
  };
  admin = await mysql.createConnection(connection);
  const [[{ version }]] = await admin.query('SELECT VERSION() AS version');
  assert.match(version, /^8\./);
  t.diagnostic(`MySQL ${version}`);

  const migrationDir = new URL('../../src/db/migrations/', import.meta.url);
  const files = (await readdir(migrationDir)).filter((file) => file.endsWith('.ts'));
  const migrations = (await Promise.all(files.map((file) => import(new URL(file, migrationDir))))).flatMap(
    Object.values,
  );

  async function openSchema(testContext, schemaMigrations = migrations) {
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
    const close = async () => {
      try {
        if (db.isInitialized) await db.destroy();
      } finally {
        await admin.query(`DROP DATABASE \`${database}\``);
      }
    };
    if (testContext === t) rootSchemas.push(close);
    else testContext.after(close);
    await db.initialize();
    return db;
  }

  return { admin, migrations, openSchema };
}

export async function seedBundleTestContent(db, metadata = contentMetadata) {
  // Keep fixture writes local to MySQL, with no Content search listener.
  await db.createQueryBuilder().insert().into(slc_item_catalog).values(metadata).callListeners(false).execute();
  return db.getRepository(slc_item_catalog).findOneByOrFail({ persistentID: metadata.persistentID });
}
