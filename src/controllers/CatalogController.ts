import { meilisearchService } from '../services/MeilisearchService.js';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { Request, Response } from 'express';
import { AppDataSource } from '../db/data-source.js';
import { ResponseUtil } from '../utils/Response.js';
import { CreateSLCItemDTO } from '../dtos/SLCItemDTO.js';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';
import { parseSLCItemEditPayload, validateSLCItemEdit, SLC_ITEM_EDIT_FIELDS } from '../dtos/SLCItemEditDTO.js';
import { catalogCollectionReturnPath, catalogReturnPath } from '../utils/catalogNavigation.js';
import { catalogRenderHelpers } from '../utils/catalogRendering.js';
import { createHash, randomBytes } from 'node:crypto';
import { In, QueryFailedError, type EntityManager } from 'typeorm';
import { ValidationResults } from '../db/entities/ValidationResults.js';
import { SearchController } from './SearchController.js';
import { bundleRelationships } from '../services/BundleRelationshipService.js';
import { contentBundleNavigation } from '../services/bundleNavigation.js';
import {
  CatalogScopeError,
  catalogFingerprint,
  normalizeCatalogItem,
  numericCatalogId,
  type CatalogCriteria,
} from '../utils/catalogSearch.js';

const CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const MAX_BULK_RECORDS = 5000;
const MAX_CONFIRMATIONS = 100;
const MAX_STORED_RECORDS = 10000;
const CATALOG_NAME = 'SLC Item Catalog';
const CATALOG_ACKNOWLEDGEMENT = 'DELETE SLC ITEM CATALOG';
type DeletionScope = 'selected' | 'matching' | 'catalog';
type ConfirmedRecord = { id: number; persistentID: string; fingerprint: string };
type DeletionConfirmation = {
  kind: 'delete' | 'search-recovery';
  owner: string;
  scope: DeletionScope;
  criteria: CatalogCriteria | null;
  records: ConfirmedRecord[];
  requiresAcknowledgement: boolean;
  expiresAt: number;
};

function bulkPayload(body: unknown, allowed?: string[]): Record<string, unknown> {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.getPrototypeOf(body) !== Object.prototype ||
    (allowed && Object.keys(body).some((key) => !allowed.includes(key)))
  ) {
    throw new CatalogScopeError('Submit a JSON object containing only the supported operation fields.');
  }
  return body as Record<string, unknown>;
}

function recordSnapshot(item: object): ConfirmedRecord {
  const normalized = normalizeCatalogItem(item);
  const id = numericCatalogId(normalized.id);
  if (id === null || typeof normalized.persistentID !== 'string' || !normalized.persistentID) {
    throw new CatalogScopeError('Catalog record identity could not be verified.', 409);
  }
  normalized.id = id;
  return {
    id,
    persistentID: normalized.persistentID,
    fingerprint: createHash('sha256').update(catalogFingerprint(normalized)).digest('hex'),
  };
}

const normalizeSearchQuery = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ');
};

const catalogItemId = numericCatalogId;

export class CatalogController {
  // main's PM2 configuration specifies one worker. This state deliberately does not survive reloads,
  // restarts or routing to another process: an unknown token always fails closed, never re-resolves scope.
  private readonly confirmations = new Map<string, DeletionConfirmation>();

  private requestOwner(req: Request): string {
    const subject = req.oidc?.user?.sub;
    if (typeof subject !== 'string' || !subject || subject.length > 255) {
      throw new CatalogScopeError('A stable authenticated administrator identity is required.', 403);
    }
    return subject;
  }

  private pruneConfirmations() {
    for (const [token, plan] of this.confirmations) {
      if (plan.expiresAt <= Date.now()) this.confirmations.delete(token);
    }
  }

  private issueConfirmation(plan: DeletionConfirmation): string {
    this.pruneConfirmations();
    const stored = [...this.confirmations.values()];
    if (
      stored.length >= MAX_CONFIRMATIONS ||
      stored.filter((entry) => entry.owner === plan.owner).length >= 5 ||
      stored.reduce((count, entry) => count + entry.records.length, plan.records.length) > MAX_STORED_RECORDS
    ) {
      throw new CatalogScopeError(
        'Too many pending confirmations. Wait for them to expire before creating another.',
        503,
      );
    }
    const token = randomBytes(32).toString('base64url');
    this.confirmations.set(token, plan);
    return token;
  }

  private async validationBlockers(manager: EntityManager, ids: number[]) {
    const rows: Array<{ id: unknown; references: unknown }> = await manager
      .getRepository(ValidationResults)
      .createQueryBuilder('validation')
      .innerJoin('validation.item', 'item')
      .select('item.id', 'id')
      .addSelect('COUNT(validation.id)', 'references')
      .where('item.id IN (:...ids)', { ids })
      .groupBy('item.id')
      .orderBy('item.id', 'ASC')
      .getRawMany();
    return rows.map((row) => {
      const id = numericCatalogId(row.id),
        references = Number(row.references);
      if (id === null || !ids.includes(id) || !Number.isSafeInteger(references) || references < 1) {
        throw new CatalogScopeError('Validation-history restrictions could not be verified.', 503);
      }
      return { type: 'validation-history', id, references };
    });
  }

  async previewBulkDeletion(req: Request, res: Response): Promise<Response> {
    try {
      const owner = this.requestOwner(req);
      const body = bulkPayload(req.body, ['scope', 'ids', 'criteria']);
      const scope = body.scope;
      const repo = AppDataSource.getRepository(slc_item_catalog);
      let items: object[];
      let criteria: CatalogCriteria | null = null;
      if (scope === 'selected') {
        if (
          body.criteria !== undefined ||
          !Array.isArray(body.ids) ||
          !body.ids.length ||
          body.ids.length > MAX_BULK_RECORDS
        ) {
          throw new CatalogScopeError(`Select between 1 and ${MAX_BULK_RECORDS} explicit record IDs.`);
        }
        const parsed = body.ids.map(numericCatalogId);
        if (parsed.some((id) => id === null)) throw new CatalogScopeError('Invalid catalog item ID.');
        const ids = [...new Set(parsed as number[])].sort((a, b) => a - b);
        items = await repo.find({ where: { id: In(ids) }, order: { id: 'ASC' } });
        if (items.length !== ids.length || items.some((item) => !ids.includes((item as slc_item_catalog).id))) {
          throw new CatalogScopeError('One or more selected records no longer exist. Refresh the selection.', 409);
        }
      } else if (scope === 'matching') {
        if (body.ids !== undefined) throw new CatalogScopeError('Matching deletion accepts criteria, not record IDs.');
        const parameters = bulkPayload(body.criteria);
        const resolved = await new SearchController().resolveAllMatchingIds(parameters);
        items = resolved.records;
        criteria = resolved.criteria;
      } else if (scope === 'catalog') {
        if (body.ids !== undefined) throw new CatalogScopeError('Entire-catalog deletion does not accept record IDs.');
        // Current criteria are intentionally ignored. Never use a client-selected repository or index.
        items = await repo.find();
      } else throw new CatalogScopeError('Choose selected, matching, or catalog deletion scope.');

      if (items.length > MAX_BULK_RECORDS)
        throw new CatalogScopeError(`A maximum of ${MAX_BULK_RECORDS} records can be confirmed at once.`, 413);
      const records = items.map(recordSnapshot).sort((a, b) => a.id - b.id);
      if (new Set(records.map((record) => record.id)).size !== records.length) {
        throw new CatalogScopeError('Duplicate catalog identities prevent confirmation.', 409);
      }
      const details = {
        catalog: CATALOG_NAME,
        scope,
        count: records.length,
        ids: records.map((record) => record.id),
        criteria,
      };
      if (!records.length)
        return res.status(409).json({
          success: false,
          ...details,
          canExecute: false,
          blockers: [],
          confirmationToken: null,
          message: 'No records match this deletion scope.',
        });
      const blockers = await this.validationBlockers(AppDataSource.manager, details.ids);
      if (blockers.length)
        return res.status(409).json({
          success: false,
          ...details,
          canExecute: false,
          blockers,
          confirmationToken: null,
          message: 'Validation history prevents deletion of this scope.',
        });
      const expiresAt = Date.now() + CONFIRMATION_TTL_MS;
      // Explicit selections and matching filters can also cover the entire catalog.
      // Freeze the safeguard with the exact IDs; never expand a selection to catalog scope.
      const requiresAcknowledgement = scope === 'catalog' || (await repo.count()) === records.length;
      const confirmationToken = this.issueConfirmation({
        kind: 'delete',
        owner,
        scope,
        criteria,
        records,
        expiresAt,
        requiresAcknowledgement,
      });
      return res.json({
        success: true,
        ...details,
        canExecute: true,
        blockers,
        confirmationToken,
        expiresAt: new Date(expiresAt).toISOString(),
        requiredAcknowledgement: requiresAcknowledgement ? CATALOG_ACKNOWLEDGEMENT : null,
      });
    } catch (error) {
      return res.status(error instanceof CatalogScopeError ? error.status : 503).json({
        success: false,
        message:
          error instanceof CatalogScopeError
            ? error.message
            : 'Deletion scope could not be verified. No records were deleted.',
      });
    }
  }

  async executeBulkDeletion(req: Request, res: Response): Promise<Response> {
    let plan: DeletionConfirmation;
    try {
      const owner = this.requestOwner(req);
      const body = bulkPayload(req.body, ['confirmationToken', 'acknowledgement', 'recoveryToken']);
      const recovery = body.recoveryToken !== undefined;
      if (recovery && (body.confirmationToken !== undefined || body.acknowledgement !== undefined)) {
        throw new CatalogScopeError('Submit exactly one confirmation or search-recovery token.');
      }
      const token = recovery ? body.recoveryToken : body.confirmationToken;
      this.pruneConfirmations();
      const candidate =
        typeof token === 'string' && /^[\w-]{43}$/.test(token) ? this.confirmations.get(token) : undefined;
      if (!candidate || candidate.kind !== (recovery ? 'search-recovery' : 'delete')) {
        throw new CatalogScopeError(
          'Confirmation is invalid, expired, already used, or unavailable after a reload. Create a new preview.',
          409,
        );
      }
      if (candidate.owner !== owner)
        throw new CatalogScopeError('This confirmation belongs to another administrator.', 403);
      if (!recovery && candidate.requiresAcknowledgement && body.acknowledgement !== CATALOG_ACKNOWLEDGEMENT) {
        throw new CatalogScopeError(`Type ${CATALOG_ACKNOWLEDGEMENT} to confirm entire-catalog deletion.`);
      }
      plan = candidate;
      // Consume synchronously, before any asynchronous work: concurrent/repeated submits cannot replay it.
      this.confirmations.delete(token as string);
    } catch (error) {
      return res
        .status(error instanceof CatalogScopeError ? error.status : 400)
        .json({ success: false, message: error instanceof Error ? error.message : 'Invalid confirmation.' });
    }

    const ids = plan.records.map((record) => record.id);
    if (plan.kind === 'search-recovery') {
      try {
        const task = await this.cleanupDeletedIds(ids, true);
        return res.json({ success: true, recovered: true, ids, searchSynced: true, searchTaskUid: task?.taskUid });
      } catch (error) {
        return this.searchRecoveryResponse(
          res,
          plan,
          error instanceof CatalogScopeError ? error.status : 502,
          error instanceof CatalogScopeError
            ? error.message
            : 'Search cleanup could not be confirmed. No database deletion was repeated.',
        );
      }
    }
    try {
      await bundleRelationships.transaction(async (manager) => {
        const repo = manager.getRepository(slc_item_catalog);
        // Lock the complete catalog before selected rows. SLC's primary key is
        // persistentID, not numeric id: force its index so concurrent bulk
        // requests acquire the same clustered-index scan order, without an
        // id-index scan/filesort choosing a different acquisition order.
        // Read only identities here; hydrate metadata only for confirmed IDs.
        // This current locking read, never a snapshot COUNT, defines coverage.
        const catalog = await repo
          .createQueryBuilder('item')
          .select(['item.persistentID', 'item.id'])
          .useIndex('PRIMARY')
          .orderBy('item.persistentID', 'ASC')
          .setLock('pessimistic_write')
          .getMany();
        const items = await repo.find({
          where: { id: In(ids) },
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });
        if (
          items.length !== plan.records.length ||
          items.some(
            (item, index) => catalogFingerprint(recordSnapshot(item)) !== catalogFingerprint(plan.records[index]),
          )
        ) {
          throw new CatalogScopeError(
            'Confirmed records changed or disappeared. Create a new preview before deleting.',
            409,
          );
        }
        const blockers = await this.validationBlockers(manager, ids);
        if (blockers.length)
          throw new CatalogScopeError('Validation history now prevents deletion. Create a new preview.', 409);
        if (!plan.requiresAcknowledgement && catalog.length === items.length) {
          throw new CatalogScopeError(
            'The selection now covers the entire catalog. Create a new preview and type the acknowledgement.',
            409,
          );
        }
        await bundleRelationships.removeIncoming(manager, 'SLCItem', items);
        if (plan.expiresAt <= Date.now())
          throw new CatalogScopeError('Confirmation expired while waiting. Create a new preview.', 409);
        // Database cascades remain active. Suppress only entity listeners for this new bulk workflow;
        // its search cleanup must follow commit, never run from AfterRemove inside the transaction.
        await repo.remove(items, { listeners: false });
      });
      const result = await this.confirmSearchDeletion(ids, true);
      if (!result.searchSynced)
        return this.searchRecoveryResponse(
          res,
          plan,
          502,
          'The confirmed records were deleted from MySQL, but search cleanup could not be confirmed. Retry search cleanup only.',
        );
      return res.json({
        success: true,
        deleted: true,
        ids,
        count: ids.length,
        searchSynced: true,
        searchTaskUid: result.searchTaskUid,
      });
    } catch (error) {
      if (
        error instanceof QueryFailedError &&
        ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(error.driverError.code)
      ) {
        // The transaction rolls back; the token stays consumed. Never replay a mutation.
        return res.status(409).json({
          success: false,
          message: 'Deletion encountered a lock conflict. Create a new preview before retrying.',
        });
      }
      return res.status(error instanceof CatalogScopeError ? error.status : 500).json({
        success: false,
        message:
          error instanceof CatalogScopeError
            ? error.message
            : 'Database deletion could not be confirmed. Refresh the catalog before retrying.',
      });
    }
  }

  private searchRecoveryResponse(res: Response, plan: DeletionConfirmation, status: number, message: string) {
    let recoveryToken: string | null = null;
    const expiresAt = Date.now() + CONFIRMATION_TTL_MS;
    try {
      recoveryToken = this.issueConfirmation({
        ...plan,
        kind: 'search-recovery',
        expiresAt,
      });
    } catch {
      /* The database outcome must remain visible even if confirmation storage is full. */
    }
    return res.status(status).json({
      success: false,
      ...(plan.kind === 'delete' ? { deleted: true } : { recovered: false }),
      ids: plan.records.map((record) => record.id),
      count: plan.records.length,
      searchSynced: false,
      recoveryToken,
      recoveryExpiresAt: recoveryToken ? new Date(expiresAt).toISOString() : null,
      retryable: recoveryToken !== null,
      message: recoveryToken
        ? message
        : `${message} Recovery confirmation could not be stored; contact an administrator for targeted search cleanup.`,
    });
  }

  /** Search cleanup always follows the committed individual or bulk deletion. */
  private async confirmSearchDeletion(ids: number[], guardAbsent = false) {
    try {
      const task = await this.cleanupDeletedIds(ids, guardAbsent);
      return { searchSynced: true, searchTaskUid: task?.taskUid };
    } catch (error) {
      console.error('Search Deletion Error:', error);
      return { searchSynced: false };
    }
  }

  private async cleanupDeletedIds(ids: number[], guardAbsent: boolean) {
    const cleanup = () =>
      ids.length === 1
        ? meilisearchService.deleteDocument(ids[0], true)
        : meilisearchService.deleteDocuments(ids, true);
    if (!guardAbsent) return cleanup();
    // A separate REPEATABLE READ transaction locks missing unique-ID ranges while the search task runs.
    // This prevents an explicit ID reinsert between the absence check and deletion of its search document.
    // The actual deletion transaction has already committed; recovery performs no database mutations.
    return AppDataSource.transaction('REPEATABLE READ', async (manager) => {
      const existing = await manager.getRepository(slc_item_catalog).find({
        where: { id: In(ids) },
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      if (existing.length)
        throw new CatalogScopeError(
          'Search cleanup refused: confirmed numeric IDs now belong to existing catalog records.',
          409,
        );
      return cleanup();
    });
  }
  async searchCatalog(req: Request, res: Response): Promise<Response> {
    try {
      const query = normalizeSearchQuery(req.query.q);
      const searchResults = await meilisearchService.search(query);
      return ResponseUtil.sendResponse(res, searchResults, 200);
    } catch (error) {
      console.error('Search Error:', error);
      return ResponseUtil.sendError(res, 'Search operation failed', 500, error);
    }
  }

  async getCatalog(req: Request, res: Response): Promise<Response> {
    const catalog_data = await AppDataSource.getRepository(slc_item_catalog).find();
    return ResponseUtil.sendResponse(res, catalog_data, 200);
  }

  async createCatalogItem(req: Request, res: Response): Promise<Response> {
    if (!['SLCItem', 'SLCItemCatalog', 'slc_item_catalog'].includes(req.body?.catalog_type)) {
      return ResponseUtil.sendError(res, 'Only Content Catalog records are accepted here.', 400, []);
    }

    const dto = plainToInstance(CreateSLCItemDTO, { ...req.body, catalog_type: 'SLCItem' });
    const errors = await validate(dto, { whitelist: true });
    if (errors.length) return ResponseUtil.sendError(res, 'Invalid data', 400, errors);
    const repo = AppDataSource.getRepository(slc_item_catalog);
    const item = await repo.save(repo.create(dto));
    return ResponseUtil.sendResponse(res, item, 201);
  }

  async deleteCatalogItem(req: Request, res: Response): Promise<Response> {
    const numericId = catalogItemId(req.params.id);
    if (numericId === null) {
      return res.status(400).json({ success: false, message: 'Invalid catalog item ID.' });
    }
    try {
      const title = await bundleRelationships.transaction(async (manager) => {
        const repo = manager.getRepository(slc_item_catalog);
        const item = await repo.findOne({ where: { id: numericId }, lock: { mode: 'pessimistic_write' } });
        if (!item) throw new CatalogScopeError('This catalog item no longer exists.', 404);
        await bundleRelationships.removeIncoming(manager, 'SLCItem', [item]);
        await repo.remove(item, { listeners: false });
        return item.title;
      });
      const result = await this.confirmSearchDeletion([numericId]);
      if (!result.searchSynced) {
        return res.status(502).json({
          success: false,
          deleted: true,
          id: numericId,
          message:
            'The item was deleted from the database, but search-index cleanup could not be confirmed. Contact an administrator before retrying.',
        });
      }
      return res.json({ success: true, deleted: true, id: numericId, message: `Deleted “${title}”.` });
    } catch (error) {
      if (error instanceof CatalogScopeError) {
        return res.status(error.status).json({ success: false, message: error.message });
      }
      console.error('Catalog Deletion Error:', error);
      return res
        .status(500)
        .json({ success: false, message: 'Unable to delete this catalog item. Refresh the catalog before retrying.' });
    }
  }

  async editCatalogItem(req: Request, res: Response): Promise<Response | void> {
    res.set('Cache-Control', 'no-store');
    const id = catalogItemId(req.params.id);
    if (id === null) return res.status(400).send('Invalid catalog item ID.');
    try {
      const item = await AppDataSource.getRepository(slc_item_catalog).findOneBy({ id });
      if (!item) return res.status(404).send('This catalog item no longer exists.');
      const returnTo = catalogReturnPath(req.query.returnTo);
      const returnURL = new URL(returnTo, 'https://catalog.invalid');
      // Do not serialize the entity or include identifiers, relations, or history.
      const metadata = Object.fromEntries(SLC_ITEM_EDIT_FIELDS.map((field) => [field, item[field]]));
      return res.render('pages/item-edit', {
        title: 'Edit Catalog Item',
        metadata,
        updateURL: `/catalog/item/${id}/update`,
        returnTo,
        catalogURL: /^\/(?:catalog|search)\/?$/.test(returnURL.pathname) ? returnTo : '/catalog',
      });
    } catch (error) {
      console.error('Catalog Editor Error:', error);
      return res.status(500).send('Unable to load the catalog editor. Please try again.');
    }
  }

  /** POST {} retries search synchronization using MySQL, without replaying stale form data. */
  async updateCatalogItem(req: Request, res: Response): Promise<Response> {
    const numericId = catalogItemId(req.params.id);
    if (numericId === null) {
      return res.status(400).json({ success: false, message: 'Invalid catalog item ID.' });
    }
    const parsed = parseSLCItemEditPayload(req.body);
    if ('error' in parsed) {
      return res.status(400).json({ success: false, message: parsed.error, errors: { _form: [parsed.error] } });
    }

    let changed: boolean;
    try {
      const result = await AppDataSource.transaction(async (manager) => {
        // The lock lasts through save/commit. A delete either finishes before this
        // lookup (404) or waits until commit; save() cannot resurrect a missing row.
        const repo = manager.getRepository(slc_item_catalog);
        const item = await repo.findOne({ where: { id: numericId }, lock: { mode: 'pessimistic_write' } });
        if (!item) return { kind: 'missing' } as const;
        const { changes, errors } = validateSLCItemEdit(parsed.payload, item);
        if (Object.keys(errors).length) return { kind: 'invalid', errors } as const;
        const hasChanges = Object.keys(changes).length > 0;
        if (hasChanges) {
          // changes contains only normalized, explicitly allowlisted metadata.
          // Keep identifiers/relations, and index only after this transaction commits.
          Object.assign(item, changes);
          await repo.save(item, { listeners: false });
        }
        return { kind: 'saved', changed: hasChanges } as const;
      });
      if (result.kind === 'missing') {
        return res.status(404).json({ success: false, message: 'This catalog item no longer exists.' });
      }
      if (result.kind === 'invalid') {
        return res
          .status(422)
          .json({ success: false, message: 'Check the highlighted metadata fields.', errors: result.errors });
      }
      changed = result.changed;
    } catch (error) {
      console.error('Catalog Update Error:', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to confirm this catalog update. Refresh the record before retrying.',
      });
    }

    try {
      const state = await this.synchronizeCatalogItem(numericId);
      if (state === 'deleted') {
        return res.status(409).json({
          success: false,
          saved: true,
          deleted: true,
          id: numericId,
          searchSynced: true,
          message: 'The catalog item was deleted by another request after this update. It has not been recreated.',
        });
      }
    } catch (error) {
      console.error('Catalog Update Search Error:', error);
      return res.status(502).json({
        success: false,
        saved: true,
        id: numericId,
        searchSynced: false,
        retryable: true,
        message:
          'The database changes were saved, but search synchronization could not be confirmed. Retry synchronization without resubmitting metadata.',
      });
    }

    return res.json({
      success: true,
      saved: true,
      id: numericId,
      searchSynced: true,
      message: changed
        ? 'Changes saved and search synchronized.'
        : 'Search synchronized with the current catalog record.',
    });
  }

  private async synchronizeCatalogItem(id: number): Promise<'synchronized' | 'deleted'> {
    const repo = AppDataSource.getRepository(slc_item_catalog);
    let item = await repo.findOneBy({ id });
    // A bounded recheck handles an edit/delete that completes while indexing.
    // This is not an atomic transaction across MySQL and Meilisearch; other
    // writers or a process crash can still require a later explicit retry.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!item) {
        await meilisearchService.deleteDocument(id, true);
        return 'deleted';
      }
      await meilisearchService.indexCatalogItems([item], true);
      const latest = await repo.findOneBy({ id });
      if (!latest) {
        await meilisearchService.deleteDocument(id, true);
        return 'deleted';
      }
      if (JSON.stringify(latest) === JSON.stringify(item)) return 'synchronized';
      item = latest;
    }
    throw new Error('Catalog item kept changing during search synchronization');
  }

  async getCatalogItemByID(req: Request, res: Response): Promise<Response | void> {
    const { id } = req.params;
    const idNumber = catalogItemId(id);

    if (idNumber === null) {
      return res.status(400).send('Invalid catalog ID');
    }

    try {
      const item = await AppDataSource.getRepository(slc_item_catalog).findOneBy({
        id: idNumber,
      });

      if (!item) {
        return res.status(404).send('This catalog item no longer exists.');
      }

      return res.render('pages/item', {
        ...catalogRenderHelpers,
        bundleNavigation: req.app?.locals.bundlesCatalogEnabled
          ? await contentBundleNavigation(item.persistentID, req.query ?? {}, AppDataSource, req.app.locals.bundlesPrototypeEnabled === true)
          : null,
        returnTo: catalogReturnPath(req.originalUrl || `/catalog/item/${idNumber}`),
        catalogBackURL: catalogCollectionReturnPath(req.query?.returnTo),
        item,
        title: 'Item View',
      });
    } catch (error) {
      console.error('Error retrieving item:', error);
      return res.status(500).send('Internal Server Error');
    }
  }
}
