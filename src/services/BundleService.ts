import type { DataSource, EntityManager } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import type { bundle_contents } from '../db/entities/BundleContents.js';
import { slc_bundle_catalog } from '../db/entities/SLCBundleCatalog.js';
import { roles } from '../middleware/middleware.js';
import { CatalogScopeError } from '../utils/catalogSearch.js';
import {
  BundleRelationshipService,
  membershipRevision,
  type BundleTargetCatalog,
} from './BundleRelationshipService.js';

const requiredFields = ['title', 'platform_name', 'url'] as const;
const optionalStrings = ['type', 'license', 'description'] as const;
const listFields = [
  'author',
  'institution',
  'keywords',
  'features',
  'programming_language',
  'natural_language',
] as const;
const editable = new Set<string>([...requiredFields, ...optionalStrings, ...listFields, 'contains']);

type MetadataField = (typeof requiredFields | typeof optionalStrings | typeof listFields)[number];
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

function assertPersistentID(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || Array.from(value).length > 255 || !value.isWellFormed()) {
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
  for (const field of requiredFields) {
    if (Object.hasOwn(metadata, field) && typeof metadata[field] !== 'string') {
      throw new CatalogScopeError(`${field} must be a string.`);
    }
  }
  for (const field of optionalStrings) {
    if (Object.hasOwn(metadata, field) && metadata[field] !== null && typeof metadata[field] !== 'string') {
      throw new CatalogScopeError(`${field} must be a string or null.`);
    }
  }
  for (const field of listFields) {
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
  ) {}

  async getBundle(persistentID: string) {
    assertPersistentID(persistentID);
    return this.db.transaction('REPEATABLE READ', async (manager) => {
      const bundle = await manager.getRepository(slc_bundle_catalog).findOneBy({ persistentID });
      if (!bundle) return null;
      return {
        bundle,
        ...(await this.relationships.view(manager, bundle)),
        appearsIn: await this.relationships.appearsIn(manager, 'SLCBundle', persistentID),
      };
    });
  }

  async getAppearsIn(catalog: BundleTargetCatalog, persistentID: string) {
    assertPersistentID(persistentID);
    if (catalog !== 'SLCBundle' && catalog !== 'SLCItem') throw new CatalogScopeError('Unknown Bundle target catalog.');
    return this.db.transaction('REPEATABLE READ', (manager) =>
      this.relationships.appearsIn(manager, catalog, persistentID),
    );
  }

  async upsert(actor: BundleActor | null, persistentID: string, patch: BundlePatch, expectedRevision?: string) {
    authorize(actor, roles.contributor);
    assertPersistentID(persistentID);
    const { metadata, contains } = parsePatch(patch);
    return this.relationships.transaction(async (manager) => {
      const repo = manager.getRepository(slc_bundle_catalog);
      const existing = await repo.findOne({ where: { persistentID }, lock: { mode: 'pessimistic_write' } });
      if (expectedRevision !== undefined) {
        if (
          !existing ||
          membershipRevision(existing, await this.relationships.ordered(manager, existing.id)) !== expectedRevision
        ) {
          revisionConflict();
        }
      }
      if (!existing && requiredFields.some((field) => metadata[field] === undefined)) {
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
      return { bundle, ...(await this.relationships.view(manager, bundle)) };
    });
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
    await this.relationships.transaction(async (manager) => {
      const bundle = await this.lockBundle(manager, persistentID);
      await this.relationships.removeIncoming(manager, 'SLCBundle', [bundle]);
      await manager.getRepository(slc_bundle_catalog).delete(bundle.id);
    });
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
