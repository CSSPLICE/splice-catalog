import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { DataSource } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import { slc_bundle_catalog } from '../db/entities/SLCBundleCatalog.js';
import { roles } from '../middleware/middleware.js';
import {
  bundleSnapshotFindings,
  loadBundleVocabulary,
  parseBundleMetadata,
  type MetadataFinding,
} from '../services/BundleMetadata.js';
import { BundleService, type BundlePatch } from '../services/BundleService.js';
import type { BundleSearch } from '../services/BundleSearch.js';
import { parseUploadJSON } from '../services/CatalogUpload.js';
import { CatalogScopeError } from '../utils/catalogSearch.js';

type ImportRecord = {
  number: number;
  title: unknown;
  persistentID?: string;
  patch: BundlePatch;
  findings: MetadataFinding[];
  outcome: 'eligible' | 'committed' | 'skipped' | 'rejected';
};

export async function importLocalBundles(db: DataSource, json: string, apply = false, search?: BundleSearch) {
  const inputs = parseUploadJSON(json);
  const vocabulary = await loadBundleVocabulary(db);
  const bundles = new BundleService(db, undefined, search);
  const repository = db.getRepository(slc_bundle_catalog);
  const before = await repository.count();
  const firstOccurrence = new Map<string, number>();
  const records: ImportRecord[] = inputs.map((input, index) => {
    const number = index + 1;
    const object = input && typeof input === 'object' && !Array.isArray(input);
    const raw = object ? (input as Record<string, unknown>) : {};
    const { persistentID, patch, findings } = parseBundleMetadata(raw, vocabulary);
    if (!object) {
      findings.splice(0, findings.length, {
        property: 'record',
        code: 'malformedRecord',
        severity: 'error',
        message: 'Each input must be a JSON object.',
      });
    }
    if (persistentID !== undefined && raw.catalog_type === 'SLCBundle') {
      const first = firstOccurrence.get(persistentID);
      if (first === undefined) firstOccurrence.set(persistentID, number);
      else
        findings.push({
          property: 'persistentID',
          code: 'repeatedID',
          severity: 'error',
          message: `Persistent ID first occurs on record ${first}.`,
        });
    }
    const outcome = findings.some(({ severity }) => severity === 'error') ? 'rejected' : 'eligible';
    return { number, title: raw.title, persistentID, patch, findings, outcome };
  });

  const valid = records.filter(({ outcome }) => outcome === 'eligible').length;
  const actor = { subject: 'local-development-bundle-import', roles: [roles.admin] };
  for (const record of records) {
    const { persistentID, patch } = record;
    if (record.outcome !== 'eligible' || persistentID === undefined) continue;
    if (!apply) {
      if (await repository.existsBy({ persistentID })) record.outcome = 'skipped';
      continue;
    }
    try {
      // The create-only check runs under the relationship transaction lock.
      const result = await bundles.upsert(actor, persistentID, patch, null);
      record.outcome = 'committed';
      if ('searchSynced' in result && result.searchSynced === false) {
        record.findings.push({
          property: 'record',
          code: 'searchSyncFailed',
          severity: 'light-warning',
          message: `The Bundle committed. Retry search synchronization for ID ${result.bundle.id}.`,
        });
      }
    } catch (error) {
      if (error instanceof CatalogScopeError && error.status === 409) {
        record.outcome = 'skipped';
      } else {
        record.outcome = 'rejected';
        record.findings.push({
          property: 'record',
          code: 'writeFailed',
          severity: 'error',
          message: error instanceof CatalogScopeError ? error.message : 'The Bundle transaction failed.',
        });
      }
    }
  }

  for (const record of records) {
    if (record.outcome !== 'committed') continue;
    try {
      const snapshot = await bundles.getBundle(record.persistentID!);
      if (!snapshot) throw new Error('Bundle no longer exists.');
      record.findings = bundleSnapshotFindings(record.findings, snapshot);
    } catch {
      record.findings.push({
        property: 'contains',
        code: 'inspectionFailed',
        severity: 'light-warning',
        message: 'The Bundle committed, but its relationships could not be inspected.',
      });
    }
  }

  const findings = records.flatMap((record) => record.findings);
  return {
    mode: apply ? 'apply' : 'dry-run',
    total: records.length,
    valid,
    blockingValidation: records.length - valid,
    eligible: records.filter(({ outcome }) => outcome === 'eligible').length,
    committed: records.filter(({ outcome }) => outcome === 'committed').length,
    skipped: records.filter(({ outcome }) => outcome === 'skipped').length,
    rejected: records.filter(({ outcome }) => outcome === 'rejected').length,
    warningBearing: records.filter(({ findings }) => findings.some(({ severity }) => severity.endsWith('-warning')))
      .length,
    heavyWarnings: findings.filter(({ severity }) => severity === 'heavy-warning').length,
    lightWarnings: findings.filter(({ severity }) => severity === 'light-warning').length,
    legacyAliases: findings.filter(({ code }) => code === 'legacyOpenDSA').length,
    duplicateIDs: findings.filter(({ code }) => code === 'repeatedID').length,
    relationshipDeclarations: records.filter(({ patch }) => Object.hasOwn(patch, 'contains')).length,
    before,
    after: await repository.count(),
    records: records.map(({ patch, ...record }) => ({
      ...record,
      declaredMemberships: patch.contains?.length ?? null,
    })),
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      file: { type: 'string', default: 'data/OpenDSABooks.json' },
      apply: { type: 'boolean' },
      database: { type: 'string' },
      'server-uuid': { type: 'string' },
    },
  });
  const db = AppDataSource;
  const target = db.options;
  if (
    process.env.NODE_ENV !== 'development' ||
    process.cwd() !== '/app' ||
    !existsSync('/.dockerenv') ||
    target.type !== 'mysql' ||
    target.host !== 'db' ||
    target.port !== 3306 ||
    !values.database ||
    target.database !== values.database ||
    !values['server-uuid']
  ) {
    throw new Error(
      'Run inside the development Compose catalog service with the confirmed --database and --server-uuid.',
    );
  }
  const json = await readFile(values.file!, 'utf8');
  db.setOptions({ logging: [] });
  await db.initialize();
  try {
    const [server] = await db.query('SELECT @@server_uuid AS uuid, DATABASE() AS schemaName');
    if (server.uuid !== values['server-uuid'] || server.schemaName !== values.database) {
      throw new Error('The connected MySQL server and schema must match the confirmed development target.');
    }
    const report = await importLocalBundles(db, json, values.apply);
    console.log(JSON.stringify(report, null, 2));
    if (report.rejected) process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
