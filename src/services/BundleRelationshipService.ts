import { createHash } from 'node:crypto';
import { In, IsNull, type DataSource, type EntityManager } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import { bundle_contents } from '../db/entities/BundleContents.js';
import { slc_bundle_catalog } from '../db/entities/SLCBundleCatalog.js';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';
import { CatalogScopeError } from '../utils/catalogSearch.js';

export type BundleTargetCatalog = 'SLCBundle' | 'SLCItem';
type Identity = { id: number; persistentID: string };
type NamedIdentity = Identity & { title: string | null };
type Parent = Identity & { type: string | null };
type Target = NamedIdentity & { catalog: BundleTargetCatalog };
type ResolutionIssue = 'missing' | 'wrong-level' | 'ambiguous' | 'unknown-parent-type' | 'self-reference';
type Resolution = { expectedCatalog: BundleTargetCatalog | null } & (
  | { target: Target; issue: null }
  | { target: null; issue: ResolutionIssue }
);
type Candidates = {
  bundles: Map<string, Parent & NamedIdentity>;
  content: Map<string, NamedIdentity>;
};

// MySQL named locks are connection-scoped and must be released after commit or rollback.
const graphLock = "CONCAT('splice-bundles:', LEFT(SHA2(DATABASE(), 256), 48))";
const queryBatchSize = 1000;

function* idBatches(ids: Iterable<string>) {
  const distinct = [...new Set(ids)].sort();
  for (let start = 0; start < distinct.length; start += queryBatchSize) {
    yield distinct.slice(start, start + queryBatchSize);
  }
}

function resolve(parent: Parent, persistentID: string, candidates: Candidates): Resolution {
  const expectedCatalog =
    parent.type === 'book' || parent.type === 'chapter' ? 'SLCBundle' : parent.type === 'section' ? 'SLCItem' : null;
  const bundle = candidates.bundles.get(persistentID);
  const content = candidates.content.get(persistentID);
  if (parent.persistentID === persistentID) return { expectedCatalog, target: null, issue: 'self-reference' };
  if (bundle && content) return { expectedCatalog, target: null, issue: 'ambiguous' };
  if (!expectedCatalog) return { expectedCatalog, target: null, issue: 'unknown-parent-type' };
  if (!bundle && !content) return { expectedCatalog, target: null, issue: 'missing' };
  if (expectedCatalog === 'SLCItem' && content) {
    return { expectedCatalog, target: { ...content, catalog: 'SLCItem' }, issue: null };
  }
  if (bundle && bundle.type === (parent.type === 'book' ? 'chapter' : 'section') && expectedCatalog === 'SLCBundle') {
    return { expectedCatalog, target: { id: bundle.id, title: bundle.title, persistentID, catalog: 'SLCBundle' }, issue: null };
  }
  return { expectedCatalog, target: null, issue: 'wrong-level' };
}

function databaseResolution({ expectedCatalog, target }: Resolution) {
  return {
    expected_target_catalog: expectedCatalog,
    resolved_content_id: target?.catalog === 'SLCItem' ? target.id : null,
    resolved_bundle_id: target?.catalog === 'SLCBundle' ? target.id : null,
  };
}

function candidateDetails(persistentID: string, candidates: Candidates): Target[] {
  const bundle = candidates.bundles.get(persistentID);
  const content = candidates.content.get(persistentID);
  const details: Target[] = [];
  if (bundle) details.push({ ...bundle, catalog: 'SLCBundle' });
  if (content) details.push({ ...content, catalog: 'SLCItem' });
  return details;
}

function projectMembership(row: bundle_contents, parent: Parent, candidates: Candidates) {
  const resolution = resolve(parent, row.target_persistent_id, candidates);
  const stored = databaseResolution(resolution);
  // Recheck identity and level on reads too, including rows written by older Content writers.
  const target =
    row.resolved_bundle_id === stored.resolved_bundle_id && row.resolved_content_id === stored.resolved_content_id
      ? resolution.target
      : null;
  return {
    position: row.position,
    persistentID: row.target_persistent_id,
    expectedCatalog: resolution.expectedCatalog,
    target,
    issue: target ? null : (resolution.issue ?? 'unresolved'),
    ...(target ? {} : { candidates: candidateDetails(row.target_persistent_id, candidates) }),
  } as const;
}

export function membershipRevision(parent: Parent, rows: bundle_contents[]): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        parent.id,
        parent.type,
        rows.map((row) => [
          row.position,
          row.target_persistent_id,
          row.expected_target_catalog,
          row.resolved_content_id,
          row.resolved_bundle_id,
        ]),
      ]),
    )
    .digest('hex');
}

export class BundleRelationshipService {
  constructor(private readonly db: DataSource = AppDataSource) {}

  async transaction<T>(work: (manager: EntityManager) => Promise<T>): Promise<T> {
    const runner = this.db.createQueryRunner();
    let connection: { destroy(): void } | undefined;
    try {
      connection = await runner.connect();
      const [lock] = await runner.query(`SELECT GET_LOCK(${graphLock}, 10) AS acquired`);
      if (Number(lock.acquired) !== 1)
        throw new CatalogScopeError('Bundle relationships are busy. Refresh and retry.', 409);
      return await runner.manager.transaction('REPEATABLE READ', work);
    } finally {
      try {
        if (connection) await runner.query(`SELECT RELEASE_LOCK(${graphLock})`);
      } catch (error) {
        // A pooled connection must never be returned with an advisory lock still held.
        connection?.destroy();
        console.error('Unable to release the Bundle relationship lock:', error);
      } finally {
        await runner.release();
      }
    }
  }

  private async candidates(manager: EntityManager, ids: Iterable<string>, lock = false): Promise<Candidates> {
    const bundles: Candidates['bundles'] = new Map();
    const content: Candidates['content'] = new Map();
    for (const batch of idBatches(ids)) {
      const lookup = {
        where: { persistentID: In(batch) },
        ...(lock ? { lock: { mode: 'pessimistic_read' as const } } : {}),
      };
      const exact = new Set(batch);
      const items = await manager
        .getRepository(slc_item_catalog)
        .find({ ...lookup, select: { id: true, persistentID: true, title: true } });
      const children = await manager.getRepository(slc_bundle_catalog).find({
        ...lookup,
        select: { id: true, persistentID: true, type: true, title: true },
      });
      // A collation-insensitive Content query can return a different persistent ID.
      for (const item of items) if (exact.has(item.persistentID)) content.set(item.persistentID, item);
      for (const child of children) if (exact.has(child.persistentID)) bundles.set(child.persistentID, child);
    }
    return { bundles, content };
  }

  ordered(manager: EntityManager, parentId: number) {
    return manager.getRepository(bundle_contents).find({
      where: { parent_bundle_id: parentId },
      order: { position: 'ASC' },
    });
  }

  async view(manager: EntityManager, parent: Parent) {
    const rows = await this.ordered(manager, parent.id);
    const candidates = await this.candidates(
      manager,
      rows.map((row) => row.target_persistent_id),
    );
    return {
      revision: membershipRevision(parent, rows),
      contains: rows.map((row) => projectMembership(row, parent, candidates)),
    };
  }

  async expandableParents(manager: EntityManager, ids: number[]) {
    if (!ids.length) return new Set<number>();
    const rows = await manager.getRepository(bundle_contents).find({
      where: { parent_bundle_id: In(ids) },
      relations: { parent: true },
    });
    const candidates = await this.candidates(manager, rows.map((row) => row.target_persistent_id));
    const expandable = new Set<number>();
    for (const row of rows) {
      if (!expandable.has(row.parent_bundle_id) && projectMembership(row, row.parent, candidates).target) {
        expandable.add(row.parent_bundle_id);
      }
    }
    return expandable;
  }

  async inspectTarget(manager: EntityManager, parent: Parent, persistentID: string) {
    const candidates = await this.candidates(manager, [persistentID]);
    const resolution = resolve(parent, persistentID, candidates);
    return { ...resolution, persistentID, ...(resolution.target ? {} : { candidates: candidateDetails(persistentID, candidates) }) };
  }

  async appearsIn(manager: EntityManager, catalog: BundleTargetCatalog, persistentID: string) {
    const candidates = await this.candidates(manager, [persistentID]);
    const target = (catalog === 'SLCBundle' ? candidates.bundles : candidates.content).get(persistentID);
    if (!target) return [];
    const rows = await manager.getRepository(bundle_contents).find({
      where: {
        target_persistent_id: persistentID,
        ...(catalog === 'SLCBundle' ? { resolved_bundle_id: target.id } : { resolved_content_id: target.id }),
      },
      relations: { parent: true },
      order: { parent_bundle_id: 'ASC', position: 'ASC' },
    });
    const parents = new Map<number, { id: number; persistentID: string; type: string | null; title: string }>();
    for (const row of rows) {
      if (projectMembership(row, row.parent, candidates).target) {
        const { id, persistentID, type, title } = row.parent;
        parents.set(id, { id, persistentID, type, title });
      }
    }
    return [...parents.values()];
  }

  async replace(manager: EntityManager, parent: Parent, declarations: string[]) {
    const candidates = await this.candidates(manager, declarations, true);
    const repo = manager.getRepository(bundle_contents);
    await repo.delete({ parent_bundle_id: parent.id });
    for (let start = 0; start < declarations.length; start += queryBatchSize) {
      await repo.insert(
        declarations.slice(start, start + queryBatchSize).map((persistentID, offset) => ({
          parent_bundle_id: parent.id,
          position: start + offset,
          target_persistent_id: persistentID,
          ...databaseResolution(resolve(parent, persistentID, candidates)),
        })),
      );
    }
  }

  async revalidate(manager: EntityManager, persistentID: string, outgoingParent?: number) {
    const repo = manager.getRepository(bundle_contents);
    const rows = await repo.find({
      where: [
        { target_persistent_id: persistentID },
        ...(outgoingParent === undefined ? [] : [{ parent_bundle_id: outgoingParent }]),
      ],
      relations: { parent: true },
    });
    const candidates = await this.candidates(
      manager,
      rows.map((row) => row.target_persistent_id),
      true,
    );
    for (const row of rows) {
      const resolved = databaseResolution(resolve(row.parent, row.target_persistent_id, candidates));
      if (
        row.resolved_bundle_id !== resolved.resolved_bundle_id ||
        row.resolved_content_id !== resolved.resolved_content_id ||
        row.expected_target_catalog !== resolved.expected_target_catalog
      ) {
        await repo.update({ parent_bundle_id: row.parent_bundle_id, position: row.position }, resolved);
      }
    }
  }

  async removeIncoming(manager: EntityManager, catalog: BundleTargetCatalog, targets: Identity[]) {
    // The FKs cascade resolved rows. Clean up only declarations that identify this catalog unambiguously.
    const { ambiguous, unresolved } = await this.removalScope(manager, catalog, targets);
    // A Content insert can commit before its reconciliation worker runs.
    for (const target of ambiguous) await this.revalidate(manager, target.persistentID);
    const repo = manager.getRepository(bundle_contents);
    for (const filter of unresolved) await repo.delete(filter);
  }

  async incomingForRemoval(manager: EntityManager, catalog: BundleTargetCatalog, targets: Identity[]) {
    const { attributable, unresolved } = await this.removalScope(manager, catalog, targets);
    const ids = In(attributable.map(({ id }) => id));
    return manager.getRepository(bundle_contents).find({
      where: [catalog === 'SLCBundle' ? { resolved_bundle_id: ids } : { resolved_content_id: ids }, ...unresolved],
      relations: { parent: true },
      order: { parent_bundle_id: 'ASC', position: 'ASC' },
    });
  }

  private async removalScope(manager: EntityManager, catalog: BundleTargetCatalog, targets: Identity[]) {
    const ids = targets.map(({ persistentID }) => persistentID);
    const candidates = await this.candidates(manager, ids, true);
    const other = catalog === 'SLCBundle' ? candidates.content : candidates.bundles;
    const attributable = targets.filter(({ persistentID }) => !other.has(persistentID));
    const ambiguous = targets.filter(({ persistentID }) => other.has(persistentID));
    const unresolved = Array.from(idBatches(attributable.map(({ persistentID }) => persistentID)), (batch) => ({
      target_persistent_id: In(batch),
      resolved_bundle_id: IsNull(),
      resolved_content_id: IsNull(),
    }));
    return { attributable, ambiguous, unresolved };
  }
}

export const bundleRelationships = new BundleRelationshipService();
