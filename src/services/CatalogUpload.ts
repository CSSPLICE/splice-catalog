import { validate } from 'class-validator';
import type { DataSource } from 'typeorm';
import { dataset_catalog } from '../db/entities/DatasetCatalog.js';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';
import { slc_tools_catalog } from '../db/entities/SLCToolsCatalog.js';
import type { CatalogType } from '../db/entities/ValidationJob.js';
import type { Severity } from '../db/entities/ValidationJobConstraint.js';
import { roles } from '../middleware/middleware.js';
import { CatalogScopeError } from '../utils/catalogSearch.js';
import logger from '../utils/logger.js';
import {
  bundleSectionFinding,
  loadBundleVocabulary,
  parseBundleMetadata,
  type MetadataFinding,
} from './BundleMetadata.js';
import { BundleService, isBundlePersistentID, type BundleActor } from './BundleService.js';
import { ContentReconciliation } from './ContentReconciliation.js';

const catalogEntities = {
  SLCItem: slc_item_catalog,
  SLCToolsCatalog: slc_tools_catalog,
  DatasetCatalog: dataset_catalog,
};
const bundleOrder = new Map<string, number>([
  ['section', 0],
  ['chapter', 1],
  ['book', 2],
]);
type ExistingCatalogEntity = slc_item_catalog | slc_tools_catalog | dataset_catalog;

type InputRecord = Record<string, unknown>;
type UploadRecord = {
  number: number;
  input: InputRecord | null;
  catalog: CatalogType | null;
  persistentID: string | null;
};
export type RecordOutcome = 'saved' | 'updated' | 'rejected';
type Report = (record: UploadRecord, findings: MetadataFinding[], outcome?: RecordOutcome) => void;

export function catalogOf(input: unknown): CatalogType | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const type = (input as InputRecord).catalog_type;
  return type === 'SLCBundle' || (typeof type === 'string' && Object.hasOwn(catalogEntities, type))
    ? (type as CatalogType)
    : null;
}

export function parseUploadJSON(json: string): unknown[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function finding(property: string, code: string, severity: Severity, message: string): MetadataFinding {
  return { property, code, severity, message };
}

const blocked = (findings: MetadataFinding[]) => findings.some(({ severity }) => severity === 'error');

export class CatalogUpload {
  private readonly bundles: BundleService;
  private readonly reconciliation: ContentReconciliation;

  constructor(
    private readonly db: DataSource,
    private readonly bundleWrites: boolean,
  ) {
    this.bundles = new BundleService(db);
    this.reconciliation = new ContentReconciliation(db);
  }

  async process(inputs: unknown[], actor: BundleActor, report: Report) {
    const records: UploadRecord[] = inputs.map((input, index) => {
      const object = input && typeof input === 'object' && !Array.isArray(input) ? (input as InputRecord) : null;
      return {
        number: index + 1,
        input: object,
        catalog: catalogOf(object),
        persistentID: isBundlePersistentID(object?.persistentID) ? object.persistentID : null,
      };
    });
    const firstOccurrence = new Map<CatalogType, Map<string, number>>();
    const bundles: UploadRecord[] = [];
    for (const record of records) {
      const { input, catalog, persistentID } = record;
      if (!input || !catalog) {
        const detail = typeof input?.catalog_type === 'string' ? ` “${input.catalog_type}”` : '';
        const error = !input
          ? finding('record', 'malformedRecord', 'error', 'Each input record must be a JSON object.')
          : finding('catalog_type', 'unsupportedCatalog', 'error', `Unknown or unsupported catalog type${detail}.`);
        report(record, [error], 'rejected');
        continue;
      }
      if (persistentID !== null) {
        const byId = firstOccurrence.get(catalog) ?? new Map<string, number>();
        const first = byId.get(persistentID);
        if (first !== undefined) {
          report(
            record,
            [
              finding(
                'persistentID',
                'repeatedID',
                'error',
                `This catalog and persistent ID already occur on record ${first}.`,
              ),
            ],
            'rejected',
          );
          continue;
        }
        byId.set(persistentID, record.number);
        firstOccurrence.set(catalog, byId);
      }
      if (catalog === 'SLCBundle') {
        bundles.push(record);
      } else {
        await this.processExistingCatalog(record, catalog, input, actor, report);
      }
    }
    if (bundles.length) await this.processBundles(bundles, actor, report);
  }

  private async processExistingCatalog(
    record: UploadRecord,
    catalog: keyof typeof catalogEntities,
    input: InputRecord,
    actor: BundleActor,
    report: Report,
  ) {
    const target = catalogEntities[catalog];
    const entity = this.db.getRepository<ExistingCatalogEntity>(target).create(input);
    const findings: MetadataFinding[] = [];
    let outcome: RecordOutcome;
    try {
      // Dataset uses storage metadata only. Preserve its existing ingestion contract.
      const errors = await validate(entity, { forbidUnknownValues: false });
      for (const error of errors) {
        for (const [code, message] of Object.entries(error.constraints ?? {})) {
          // Update notices use the transaction result so they never claim a write that failed.
          if (code !== 'duplicate')
            findings.push(finding(error.property, code, error.contexts?.[code]?.severity ?? 'error', message));
        }
      }
      if (blocked(findings)) {
        report(record, findings, 'rejected');
        return;
      }
      const created = await this.db.transaction(async (manager) => {
        const repo = manager.getRepository<ExistingCatalogEntity>(target);
        const where = entity instanceof slc_item_catalog ? { persistentID: entity.persistentID } : { id: entity.id };
        if (!(entity instanceof slc_item_catalog) && entity.id !== undefined && !actor.roles.includes(roles.admin)) {
          throw new CatalogScopeError('Only an administrator can supply an internal catalog ID.', 403);
        }
        const existing = Object.values(where).every((value) => value != null)
          ? await repo.findOne({ where, lock: { mode: 'pessimistic_write' } })
          : null;
        if (entity instanceof slc_item_catalog) {
          if (existing instanceof slc_item_catalog && existing.persistentID !== entity.persistentID) {
            throw new CatalogScopeError('Persistent ID conflicts with an existing Content record.', 409);
          }
          // Content IDs are generated by the database and cannot be reassigned through a file.
          delete (entity as Partial<slc_item_catalog>).id;
        }
        await repo.save(entity);
        return !existing;
      });
      outcome = created ? 'saved' : 'updated';
      if (!created) findings.push(finding('record', 'updated', 'notice', 'Updated the existing catalog record.'));
    } catch (error) {
      this.reportWriteFailure(record, findings, error, report);
      return;
    }
    if (outcome === 'saved' && entity instanceof slc_item_catalog) {
      await this.reconcileContent(entity.persistentID, findings);
    }
    report(record, findings, outcome);
  }

  private async reconcileContent(persistentID: string, findings: MetadataFinding[]) {
    try {
      if (!(await this.reconciliation.run(persistentID))) return;
    } catch (error) {
      logger.error('Unable to process committed Content reconciliation', error);
    }
    findings.push(
      finding(
        'record',
        'reconciliationPending',
        'light-warning',
        'Content was saved. Bundle membership reconciliation is queued for retry.',
      ),
    );
  }

  private async processBundles(records: UploadRecord[], actor: BundleActor, report: Report) {
    let vocabulary;
    try {
      vocabulary = await loadBundleVocabulary(this.db);
    } catch (error) {
      logger.error('Unable to load the Bundle validation vocabulary', error);
      for (const record of records) {
        report(
          record,
          [finding('record', 'vocabularyUnavailable', 'error', 'Bundle validation sources are unavailable.')],
          'rejected',
        );
      }
      return;
    }

    const ordered = records.map((record) => ({ record, ...parseBundleMetadata(record.input!, vocabulary) }));
    ordered.sort((a, b) => (bundleOrder.get(a.patch.type ?? '') ?? 3) - (bundleOrder.get(b.patch.type ?? '') ?? 3));
    const committed: { record: UploadRecord; persistentID: string }[] = [];
    for (const { record, persistentID, patch, findings } of ordered) {
      if (!this.bundleWrites) {
        findings.push(finding('record', 'bundleWritesDisabled', 'error', 'Bundle writes are disabled on this server.'));
      }
      if (!persistentID || blocked(findings)) {
        report(record, findings, 'rejected');
        continue;
      }
      try {
        const { created } = await this.bundles.upsert(actor, persistentID, patch);
        committed.push({ record, persistentID });
        const metadataFindings = findings.filter(({ code }) => code !== 'emptySection');
        if (!created)
          metadataFindings.push(finding('persistentID', 'updated', 'notice', 'Updated the existing Bundle.'));
        report(record, metadataFindings, created ? 'saved' : 'updated');
      } catch (error) {
        this.reportWriteFailure(record, findings, error, report);
      }
    }

    // Read the graph after writes finish so diagnostics include later commits and exclude rolled-back records.
    for (const { record, persistentID } of committed) {
      const findings: MetadataFinding[] = [];
      try {
        const current = await this.bundles.getBundle(persistentID);
        if (!current) throw new Error('Bundle was removed before review.');
        for (const membership of current.contains) {
          if (membership.issue) {
            findings.push(
              finding(
                'contains',
                membership.issue,
                'light-warning',
                `Member ${membership.position + 1} “${membership.persistentID}” could not be resolved (${membership.issue}).`,
              ),
            );
          }
        }
        const structure = bundleSectionFinding(current.bundle, current.contains.length);
        if (structure) findings.push(structure);
      } catch (error) {
        logger.error('Unable to inspect committed Bundle memberships', error);
        findings.push(
          finding(
            'contains',
            'inspectionFailed',
            'light-warning',
            'Bundle was saved. Memberships could not be inspected for this review.',
          ),
        );
      }
      if (findings.length) report(record, findings);
    }
  }

  private reportWriteFailure(record: UploadRecord, prior: MetadataFinding[], error: unknown, report: Report) {
    if (!(error instanceof CatalogScopeError)) {
      logger.error(`Upload record ${record.number} failed to commit`, {
        errorType: error instanceof Error ? error.name : 'unknown',
      });
    }
    report(
      record,
      [
        ...prior,
        finding(
          'record',
          'writeFailed',
          'error',
          error instanceof CatalogScopeError ? error.message : 'The record could not be saved.',
        ),
      ],
      'rejected',
    );
  }
}
