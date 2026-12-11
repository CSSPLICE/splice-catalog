import { createHash, randomBytes } from 'node:crypto';
import { In, QueryFailedError, type EntityTarget } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import { slc_tools_catalog } from '../db/entities/SLCToolsCatalog.js';
import { dataset_catalog } from '../db/entities/DatasetCatalog.js';
import { CatalogScopeError, catalogFingerprint, numericCatalogId } from '../utils/catalogSearch.js';

type CatalogType = 'tools' | 'datasets';
type CatalogRecord = { id: number };
type Snapshot = { id: number; fingerprint: string };
type Confirmation = {
  owner: string;
  catalog: CatalogType;
  records: Snapshot[];
  requiresAcknowledgement: boolean;
  expiresAt: number;
};

// These descriptors are selected only by literal controller bindings, never by submitted catalog/entity names.
const catalogs: Record<CatalogType, { entity: EntityTarget<CatalogRecord>; name: string; acknowledgement: string }> = {
  tools: { entity: slc_tools_catalog, name: 'Tools Catalog', acknowledgement: 'DELETE TOOLS CATALOG' },
  datasets: { entity: dataset_catalog, name: 'Dataset Catalog', acknowledgement: 'DELETE DATASET CATALOG' },
};
const TTL_MS = 5 * 60 * 1000;
const MAX_SELECTION = 5000;
const MAX_CONFIRMATIONS = 100;
const MAX_PER_OWNER = 5;
const MAX_STORED_RECORDS = 10000;

function payload(value: unknown, allowed: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((key) => !allowed.includes(key))
  ) {
    throw new CatalogScopeError('Submit a JSON object containing only the supported operation fields.');
  }
  return value as Record<string, unknown>;
}

function owner(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 255) {
    throw new CatalogScopeError('A stable authenticated administrator identity is required.', 403);
  }
  return value;
}

function snapshot(record: CatalogRecord): Snapshot {
  const id = numericCatalogId(record.id);
  if (id === null) throw new CatalogScopeError('Catalog record identity could not be verified.', 409);
  // Hash the actual hydrated metadata, including nullable/legacy TEXT values. Do not apply SLC normalization.
  return {
    id,
    fingerprint: createHash('sha256')
      .update(catalogFingerprint({ ...record, id }))
      .digest('hex'),
  };
}

export class CatalogDeletionConfirmationService {
  // Process-local, like SLC confirmations: reloads/other workers fail closed. No scope is ever re-resolved.
  private readonly confirmations = new Map<string, Confirmation>();

  private prune() {
    for (const [token, plan] of this.confirmations) {
      if (plan.expiresAt <= Date.now()) this.confirmations.delete(token);
    }
  }

  async preview(catalog: CatalogType, subject: unknown, input: unknown) {
    const administrator = owner(subject);
    const body = payload(input, ['scope', 'ids']);
    if (body.scope !== 'selected') throw new CatalogScopeError('Only explicit selected-ID deletion is supported.');
    if (!Array.isArray(body.ids) || !body.ids.length) throw new CatalogScopeError('Select at least one record ID.');
    if (body.ids.length > MAX_SELECTION)
      throw new CatalogScopeError(`A maximum of ${MAX_SELECTION} records can be confirmed at once.`, 413);
    const parsed = body.ids.map(numericCatalogId);
    if (parsed.some((id) => id === null)) throw new CatalogScopeError('Invalid catalog record ID.');
    const ids = parsed as number[];
    if (new Set(ids).size !== ids.length) throw new CatalogScopeError('Duplicate record IDs are not allowed.');
    ids.sort((a, b) => a - b);

    const descriptor = catalogs[catalog];
    const repo = AppDataSource.getRepository(descriptor.entity);
    const items = await repo.find({ where: { id: In(ids) }, order: { id: 'ASC' } });
    const records = items.map(snapshot);
    if (records.length !== ids.length || records.some((record, index) => record.id !== ids[index])) {
      throw new CatalogScopeError('One or more selected records no longer exist. Refresh the selection.', 409);
    }
    const requiresAcknowledgement = (await repo.count()) === ids.length;
    this.prune();
    const stored = [...this.confirmations.values()];
    if (
      stored.length >= MAX_CONFIRMATIONS ||
      stored.filter((plan) => plan.owner === administrator).length >= MAX_PER_OWNER ||
      stored.reduce((count, plan) => count + plan.records.length, records.length) > MAX_STORED_RECORDS
    ) {
      throw new CatalogScopeError(
        'Too many pending confirmations. Wait for them to expire before creating another.',
        503,
      );
    }
    const expiresAt = Date.now() + TTL_MS;
    const token = randomBytes(32).toString('base64url');
    this.confirmations.set(token, { owner: administrator, catalog, records, requiresAcknowledgement, expiresAt });
    return {
      success: true,
      catalog: descriptor.name,
      scope: 'selected',
      ids,
      count: ids.length,
      canExecute: true,
      confirmationToken: token,
      expiresAt: new Date(expiresAt).toISOString(),
      requiredAcknowledgement: requiresAcknowledgement ? descriptor.acknowledgement : null,
    };
  }

  async execute(catalog: CatalogType, subject: unknown, input: unknown) {
    const administrator = owner(subject);
    const body = payload(input, ['confirmationToken', 'acknowledgement']);
    if (body.acknowledgement !== undefined && typeof body.acknowledgement !== 'string') {
      throw new CatalogScopeError('Acknowledgement must be text.');
    }
    this.prune();
    const token = body.confirmationToken;
    const plan = typeof token === 'string' && /^[\w-]{43}$/.test(token) ? this.confirmations.get(token) : undefined;
    if (!plan)
      throw new CatalogScopeError(
        'Confirmation is invalid, expired, already used, or unavailable after a reload. Create a new preview.',
        409,
      );
    if (plan.catalog !== catalog) throw new CatalogScopeError('This confirmation belongs to another catalog.', 403);
    if (plan.owner !== administrator)
      throw new CatalogScopeError('This confirmation belongs to another administrator.', 403);
    const descriptor = catalogs[catalog];
    if (plan.requiresAcknowledgement && body.acknowledgement !== descriptor.acknowledgement) {
      throw new CatalogScopeError(`Type ${descriptor.acknowledgement} to confirm entire-catalog deletion.`);
    }
    // Validate and consume synchronously before the first await. Concurrent submits cannot replay this token.
    this.confirmations.delete(token as string);
    const ids = plan.records.map((record) => record.id);
    try {
      await AppDataSource.transaction(async (manager) => {
        const repo = manager.getRepository(descriptor.entity);
        // Acquire the complete catalog lock set first, in primary-key order. In
        // particular, never lock selected rows and then expand to the catalog:
        // concurrent bulk operations must acquire their locks in the same order.
        // This locking read sees current committed rows even at REPEATABLE READ;
        // its rows, rather than a separate snapshot count, determine coverage.
        // The transaction retains these locks until commit or rollback.
        const lockedRows = await repo.find({
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });
        const confirmedIds = new Set(ids);
        const items = lockedRows.filter((item) => confirmedIds.has(item.id));
        if (
          items.length !== plan.records.length ||
          items.some((item, index) => {
            const current = snapshot(item),
              confirmed = plan.records[index];
            return current.id !== confirmed.id || current.fingerprint !== confirmed.fingerprint;
          })
        ) {
          throw new CatalogScopeError(
            'Confirmed records changed or disappeared. Create a new preview before deleting.',
            409,
          );
        }
        const coversCatalog = lockedRows.length === items.length;
        if (!plan.requiresAcknowledgement && coversCatalog) {
          throw new CatalogScopeError(
            'The selection now covers the entire catalog. Create a new preview and type the acknowledgement.',
            409,
          );
        }
        if (plan.expiresAt <= Date.now())
          throw new CatalogScopeError('Confirmation expired while waiting. Create a new preview.', 409);
        // Existing database constraints remain authoritative. These entities have no search lifecycle hooks.
        await repo.remove(items);
      });
    } catch (error) {
      if (
        error instanceof QueryFailedError &&
        ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(error.driverError.code)
      ) {
        // TypeORM has rolled back the transaction. The consumed token remains
        // consumed; a caller must obtain a fresh preview, never replay a mutation.
        throw new CatalogScopeError('Deletion encountered a lock conflict. Create a new preview before retrying.', 409);
      }
      if (
        error instanceof QueryFailedError &&
        ['ER_ROW_IS_REFERENCED', 'ER_ROW_IS_REFERENCED_2'].includes(error.driverError.code)
      ) {
        throw new CatalogScopeError(
          'Related records prevent deletion of this selection. No records were deleted.',
          409,
        );
      }
      throw error;
    }
    return { success: true, deleted: true, catalog: descriptor.name, ids, count: ids.length };
  }
}

export const catalogDeletionConfirmations = new CatalogDeletionConfirmationService();
