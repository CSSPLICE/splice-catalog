import { In, type EntityManager } from 'typeorm';
import { bundle_contents } from '../db/entities/BundleContents.js';
import { slc_bundle_catalog } from '../db/entities/SLCBundleCatalog.js';
import { CatalogScopeError } from '../utils/catalogSearch.js';
import { bundleListFields, bundleOptionalStrings, bundleRequiredFields } from './BundleService.js';

const metadataFields = [...bundleRequiredFields, ...bundleOptionalStrings, ...bundleListFields];
const batchSize = 50;
const declarationLimit = 20_000;

export async function* exportBundleRecords(manager: EntityManager, ids: number[]) {
  let declarationCount = 0;
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const batch = ids.slice(offset, offset + batchSize);
    const rows = await manager.getRepository(slc_bundle_catalog).findBy({ id: In(batch) });
    if (rows.length !== batch.length) throw new CatalogScopeError('A Bundle is missing. Refresh and retry.', 404);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const declarations = await manager.getRepository(bundle_contents).find({
      where: { parent_bundle_id: In(batch) },
      select: { parent_bundle_id: true, target_persistent_id: true },
      order: { parent_bundle_id: 'ASC', position: 'ASC' },
      take: declarationLimit - declarationCount + 1,
    });
    declarationCount += declarations.length;
    if (declarationCount > declarationLimit) {
      throw new CatalogScopeError('Narrow the selection to at most 20,000 Bundle declarations.', 422);
    }
    const byParent = new Map<number, string[]>();
    for (const { parent_bundle_id, target_persistent_id } of declarations) {
      const ids = byParent.get(parent_bundle_id) ?? [];
      ids.push(target_persistent_id);
      byParent.set(parent_bundle_id, ids);
    }

    for (const id of batch) {
      const row = byId.get(id)!;
      const contains = byParent.get(id);
      const record = {
        catalog_type: row.catalog_type,
        persistentID: row.persistentID,
        ...Object.fromEntries(metadataFields.map((field) => [field, row[field]])),
        ...(contains ? { contains } : {}),
      };
      yield record;
    }
  }
}
