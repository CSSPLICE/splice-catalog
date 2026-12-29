import { createHash } from 'node:crypto';
import { In, type DataSource, type EntityManager } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import { BundleSearch } from './BundleSearch.js';
import { bundle_contents } from '../db/entities/BundleContents.js';
import { slc_bundle_catalog } from '../db/entities/SLCBundleCatalog.js';
import { roles } from '../middleware/middleware.js';
import { CatalogScopeError } from '../utils/catalogSearch.js';
import {
  BundleRelationshipService,
  membershipRevision,
  type BundleTargetCatalog,
} from './BundleRelationshipService.js';

export const bundleRequiredFields = ['title', 'platform_name', 'url'] as const;
export const bundleOptionalStrings = ['type', 'license', 'description'] as const;
export const bundleListFields = [
  'author',
  'institution',
  'keywords',
  'features',
  'programming_language',
  'natural_language',
] as const;
const editable = new Set<string>([...bundleRequiredFields, ...bundleOptionalStrings, ...bundleListFields, 'contains']);

type MetadataField = (typeof bundleRequiredFields | typeof bundleOptionalStrings | typeof bundleListFields)[number];
export type BundlePatch = Partial<Pick<slc_bundle_catalog, MetadataField>> & { contains?: string[] };
export type BundleActor = { subject: string; roles: readonly string[] };

function authorize(actor: BundleActor | null, minimum: roles) {
  if (typeof actor?.subject !== 'string' || !actor.subject.trim()) {
    throw new CatalogScopeError('An authenticated actor is required.', 401);
  }
  if (!Array.isArray(actor.roles) || (!actor.roles.includes(roles.admin) && !actor.roles.includes(minimum))) {
    throw new CatalogScopeError('This actor may not perform the Bundle mutation.', 403);
  }
}

export function isBundlePersistentID(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Array.from(value).length <= 255 && value.isWellFormed();
}

function assertPersistentID(value: unknown): asserts value is string {
  if (!isBundlePersistentID(value)) {
    throw new CatalogScopeError('Provide a valid persistent ID of 1–255 characters.');
  }
}

function declarations(value: unknown): string[] {
  if (!Array.isArray(value)) throw new CatalogScopeError('Memberships must be an array of persistent IDs.');
  return Array.from(value, (id) => {
    assertPersistentID(id);
    return id;
  });
}

function parsePatch(patch: BundlePatch) {
  if (
    !patch ||
    Object.getPrototypeOf(patch) !== Object.prototype ||
    Object.keys(patch).some((key) => !editable.has(key))
  ) {
    throw new CatalogScopeError('Only Bundle metadata and contains may be edited.');
  }
  const { contains, ...metadata } = patch;
  for (const field of bundleRequiredFields) {
    if (Object.hasOwn(metadata, field) && typeof metadata[field] !== 'string') {
      throw new CatalogScopeError(`${field} must be a string.`);
    }
  }
  for (const field of bundleOptionalStrings) {
    if (Object.hasOwn(metadata, field) && metadata[field] !== null && typeof metadata[field] !== 'string') {
      throw new CatalogScopeError(`${field} must be a string or null.`);
    }
  }
  for (const field of bundleListFields) {
    const value = metadata[field];
    if (
      Object.hasOwn(metadata, field) &&
      value !== null &&
      (!Array.isArray(value) || Array.from(value).some((entry) => typeof entry !== 'string'))
    ) {
      throw new CatalogScopeError(`${field} must be an array of strings or null.`);
    }
  }
  return { metadata, contains: Object.hasOwn(patch, 'contains') ? declarations(contains) : undefined };
}

function revisionConflict(): never {
  throw new CatalogScopeError('Bundle memberships changed. Refresh before editing them.', 409);
}

export class BundleService {
  constructor(
    private readonly db: DataSource = AppDataSource,
    private readonly relationships = new BundleRelationshipService(db),
    private readonly search = db === AppDataSource ? new BundleSearch(db) : undefined,
  ) {}

  private async syncSearch(ids: number[]) {
    if (!this.search) return;
    try {
      await this.search.sync(ids);
      return true;
    } catch (error) {
      console.error(`Bundle search sync failed for ${this.search.uid} IDs ${ids.join(', ')}:`, error);
      return false;
    }
  }

  async getBundle(persistentID: string) {
    assertPersistentID(persistentID);
    return this.readBundle({ persistentID });
  }

  async getBundleById(id: number) {
    return this.readBundle({ id });
  }

  async getPublicBundle(id: number) {
    return this.db.transaction('REPEATABLE READ', async (manager) => {
      const snapshot = await this.readSnapshot(manager, { id });
      if (!snapshot) return null;
      const childIds = snapshot.contains.flatMap(({ target }) => target?.catalog === 'SLCBundle' ? [target.id] : []);
      return { ...snapshot, expandable: await this.relationships.expandableParents(manager, childIds) };
    });
  }

  private readBundle(where: { id: number } | { persistentID: string }) {
    return this.db.transaction('REPEATABLE READ', (manager) => this.readSnapshot(manager, where));
  }

  private async readSnapshot(manager: EntityManager, where: { id: number } | { persistentID: string }) {
    const bundle = await manager.getRepository(slc_bundle_catalog).findOneBy(where);
    if (!bundle) return null;
    return {
      bundle,
      ...(await this.relationships.view(manager, bundle)),
      appearsIn: await this.relationships.appearsIn(manager, 'SLCBundle', bundle.persistentID),
    };
  }

  async membershipCounts(ids: number[]) {
    if (!ids.length) return new Map<number, number>();
    const rows = await this.db.getRepository(bundle_contents).createQueryBuilder('membership')
      .select('membership.parent_bundle_id', 'id')
      .addSelect('COUNT(*)', 'count')
      .where('membership.parent_bundle_id IN (:...ids)', { ids })
      .groupBy('membership.parent_bundle_id')
      .getRawMany<{ id: number; count: string }>();
    return new Map(rows.map(({ id, count }) => [id, Number(count)]));
  }

  async inspectMembership(id: number, target: string) {
    assertPersistentID(target);
    return this.db.transaction('REPEATABLE READ', async (manager) => {
      const parent = await manager.getRepository(slc_bundle_catalog).findOneBy({ id });
      if (!parent) throw new CatalogScopeError('Bundle not found.', 404);
      return this.relationships.inspectTarget(manager, parent, target);
    });
  }

  async getAppearsIn(catalog: BundleTargetCatalog, persistentID: string) {
    assertPersistentID(persistentID);
    if (catalog !== 'SLCBundle' && catalog !== 'SLCItem') throw new CatalogScopeError('Unknown Bundle target catalog.');
    return this.db.transaction('REPEATABLE READ', (manager) =>
      this.relationships.appearsIn(manager, catalog, persistentID),
    );
  }

  async upsert(actor: BundleActor | null, persistentID: string, patch: BundlePatch, expectedRevision?: string | null) {
    authorize(actor, roles.contributor);
    assertPersistentID(persistentID);
    const { metadata, contains } = parsePatch(patch);
    const result = await this.relationships.transaction(async (manager) => {
      const repo = manager.getRepository(slc_bundle_catalog);
      const existing = await repo.findOne({ where: { persistentID }, lock: { mode: 'pessimistic_write' } });
      if (existing) authorize(actor, roles.admin);
      if (expectedRevision === null && existing) throw new CatalogScopeError('This persistent ID already exists.', 409);
      if (typeof expectedRevision === 'string') {
        if (
          !existing ||
          membershipRevision(existing, await this.relationships.ordered(manager, existing.id)) !== expectedRevision
        ) {
          revisionConflict();
        }
      }
      if (!existing && bundleRequiredFields.some((field) => metadata[field] === undefined)) {
        throw new CatalogScopeError('Creating a Bundle requires a title, platform name and URL.');
      }
      const previousType = existing?.type;
      const bundle = await repo.save(
        existing
          ? Object.assign(existing, metadata)
          : repo.create({ ...metadata, persistentID, catalog_type: 'SLCBundle' }),
      );
      if (contains !== undefined) await this.relationships.replace(manager, bundle, contains);
      await this.relationships.revalidate(
        manager,
        persistentID,
        contains === undefined && previousType !== bundle.type ? bundle.id : undefined,
      );
      return { bundle, created: !existing, ...(await this.relationships.view(manager, bundle)) };
    });
    const searchSynced = await this.syncSearch([result.bundle.id]);
    return searchSynced === undefined ? result : { ...result, searchSynced };
  }

  async replaceMemberships(actor: BundleActor | null, persistentID: string, revision: string, contains: string[]) {
    return this.editMemberships(actor, persistentID, revision, () => declarations(contains));
  }

  async addMembership(actor: BundleActor | null, persistentID: string, revision: string, targetPersistentID: string) {
    return this.editMemberships(actor, persistentID, revision, (rows) => [
      ...rows.map((row) => row.target_persistent_id),
      ...declarations([targetPersistentID]),
    ]);
  }

  async removeMembership(actor: BundleActor | null, persistentID: string, revision: string, position: number) {
    return this.editMemberships(actor, persistentID, revision, (rows) => {
      if (!rows.some((row) => row.position === position))
        throw new CatalogScopeError('Membership position not found.', 404);
      return rows.filter((row) => row.position !== position).map((row) => row.target_persistent_id);
    });
  }

  async reorderMemberships(actor: BundleActor | null, persistentID: string, revision: string, positions: number[]) {
    return this.editMemberships(actor, persistentID, revision, (rows) => {
      const byPosition = new Map(rows.map((row) => [row.position, row.target_persistent_id]));
      if (
        !Array.isArray(positions) ||
        positions.length !== rows.length ||
        new Set(positions).size !== rows.length ||
        Array.from(positions).some((position) => !byPosition.has(position))
      ) {
        throw new CatalogScopeError('Reordering must include each current membership position once.');
      }
      return positions.map((position) => byPosition.get(position)!);
    });
  }

  private async editMemberships(
    actor: BundleActor | null,
    persistentID: string,
    revision: string,
    edit: (rows: bundle_contents[]) => string[],
  ) {
    authorize(actor, roles.admin);
    assertPersistentID(persistentID);
    return this.relationships.transaction(async (manager) => {
      const bundle = await this.lockBundle(manager, persistentID);
      const rows = await this.relationships.ordered(manager, bundle.id);
      if (revision !== membershipRevision(bundle, rows)) revisionConflict();
      await this.relationships.replace(manager, bundle, edit(rows));
      return { bundle, ...(await this.relationships.view(manager, bundle)) };
    });
  }

  // Content writers can call this once a new target commits. Bundle upserts reconcile their own IDs.
  async reconcileTarget(actor: BundleActor | null, persistentID: string) {
    authorize(actor, roles.admin);
    assertPersistentID(persistentID);
    await this.relationships.transaction((manager) => this.relationships.revalidate(manager, persistentID));
  }

  async deleteBundle(actor: BundleActor | null, persistentID: string) {
    authorize(actor, roles.admin);
    assertPersistentID(persistentID);
    const id = await this.relationships.transaction(async (manager) => {
      const bundle = await this.lockBundle(manager, persistentID);
      await this.relationships.removeIncoming(manager, 'SLCBundle', [bundle]);
      await manager.getRepository(slc_bundle_catalog).delete(bundle.id);
      return bundle.id;
    });
    await this.syncSearch([id]);
  }

  async previewDeletion(actor: BundleActor | null, ids: number[]) {
    authorize(actor, roles.admin);
    return this.relationships.transaction((manager) => this.deletionPlan(manager, ids));
  }

  async deleteSelected(actor: BundleActor | null, ids: number[], revision: string, expiresAt = Infinity) {
    authorize(actor, roles.admin);
    await this.relationships.transaction(async (manager) => {
      const current = await this.deletionPlan(manager, ids);
      if (revision !== current.revision || expiresAt <= Date.now()) {
        throw new CatalogScopeError('Bundles or membership relationships changed. Create a new preview.', 409);
      }
      await this.relationships.removeIncoming(manager, 'SLCBundle', current.records);
      await manager.getRepository(slc_bundle_catalog).delete(ids);
    });
    await this.syncSearch(ids);
    return ids;
  }

  private async deletionPlan(manager: EntityManager, ids: number[]) {
    if (!ids.length || ids.length > 100 || new Set(ids).size !== ids.length ||
      ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
      throw new CatalogScopeError('Select between 1 and 100 distinct Bundles.');
    }
    const bundles = await manager.getRepository(slc_bundle_catalog).find({
      where: { id: In(ids) }, order: { id: 'ASC' }, lock: { mode: 'pessimistic_write' },
    });
    if (bundles.length !== ids.length) throw new CatalogScopeError('The selection changed. Create a new preview.', 409);
    const outgoing = await manager.getRepository(bundle_contents).find({
      where: { parent_bundle_id: In(ids) },
      order: { parent_bundle_id: 'ASC', position: 'ASC' },
    });
    const incoming = (await this.relationships.incomingForRemoval(manager, 'SLCBundle', bundles)).map((row) => ({
      parentId: row.parent_bundle_id,
      parentTitle: row.parent.title,
      parentPersistentID: row.parent.persistentID,
      position: row.position,
      targetPersistentID: row.target_persistent_id,
    }));
    return {
      records: bundles.map(({ id, title, persistentID, type }) => ({ id, title, persistentID, type })),
      incoming: incoming.slice(0, 100),
      incomingCount: incoming.length,
      revision: createHash('sha256').update(JSON.stringify([bundles, outgoing, incoming])).digest('hex'),
    };
  }

  private async lockBundle(manager: EntityManager, persistentID: string) {
    const bundle = await manager.getRepository(slc_bundle_catalog).findOne({
      where: { persistentID },
      lock: { mode: 'pessimistic_write' },
    });
    if (!bundle) throw new CatalogScopeError('Bundle not found.', 404);
    return bundle;
  }
}
