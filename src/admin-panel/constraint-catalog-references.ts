import { BaseRecord, type ActionContext, type ActionRequest, type ActionResponse, type RecordJSON } from 'adminjs';
import { In } from 'typeorm';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';
import { slc_bundle_catalog } from '../db/entities/SLCBundleCatalog.js';

// Match the native AdminJS list hard limit. The shared UI offers up to 100 rows.
const MAX_PAGE_RECORDS = 500;
type CatalogReference = { id: number; persistentID: string; title: string | null };
type ConstraintRecord = RecordJSON & { catalogReference?: CatalogReference & { catalog?: 'SLCBundle' } };

/** Page-only, read-only enrichment. Historical fields and native list metadata stay intact. */
export async function addConstraintCatalogReferences(
  response: ActionResponse,
  _request: ActionRequest,
  context: ActionContext,
): Promise<ActionResponse> {
  if (context.resource.id() !== 'ValidationJobConstraint' || _request.params.resourceId !== 'ValidationJobConstraint')
    return response;
  const records = response.records as ConstraintRecord[] | undefined;
  if (!Array.isArray(records) || !response.meta) return response;
  // Never retain enrichment from an older response or a preceding hook.
  for (const record of records) delete record.catalogReference;
  response.meta.catalogRecordLookup = 'complete';
  if (!records.length) return response;
  const bundleRecords = records.filter(({ params }) => params.catalog_type === 'SLCBundle');
  if (bundleRecords.length && records.length <= MAX_PAGE_RECORDS) {
    try {
      const resource = context._admin.findResource('slc_bundle_catalog');
      const action = resource.decorate().actions.show;
      const ids = [...new Set(bundleRecords.map(({ params }) => params.persistentID)
        .filter((id): id is string => typeof id === 'string' && id.length > 0 && Array.from(id).length <= 255))];
      if (action && ids.length) {
        const bundles = await slc_bundle_catalog.find({
          where: { persistentID: In(ids) }, select: { id: true, title: true, persistentID: true },
        });
        const matches = new Map(bundles.filter((bundle) => {
          const record = new BaseRecord(bundle, resource);
          return action.isAccessible(context.currentAdmin, record) && action.isVisible(context.currentAdmin, record);
        }).map((bundle) => [bundle.persistentID, bundle]));
        for (const record of bundleRecords) {
          const match = matches.get(record.params.persistentID);
          if (match) record.catalogReference = { ...match, catalog: 'SLCBundle' };
        }
      }
    } catch {
      for (const record of bundleRecords) delete record.catalogReference;
      response.meta.catalogRecordLookup = 'unavailable';
    }
  }
  if (bundleRecords.length === records.length) return response;
  try {
    if (records.length > MAX_PAGE_RECORDS) throw new Error('Page exceeds native list limit');
    const resource = context._admin.findResource('slc_item_catalog');
    const list = resource.decorate().actions.list;
    const show = resource.decorate().actions.show;
    if (!list?.isAccessible(context.currentAdmin) || !show) {
      response.meta.catalogRecordLookup = 'restricted';
      return response;
    }
    const contentRecords = records.filter(
      ({ params }) => params.catalog_type === 'SLCItem' || (params.catalog_type == null && params.record_number == null),
    );
    const ids = [
      ...new Set(
        contentRecords
          .map((record) => record.params.persistentID)
          .filter(
            (value): value is string =>
              typeof value === 'string' && !!value.trim() && value.length <= 1020 && Array.from(value).length <= 255,
          ),
      ),
    ];
    if (!ids.length) return response;
    const items = await slc_item_catalog.find({
      select: { id: true, persistentID: true, title: true },
      where: { persistentID: In(ids) },
      take: ids.length,
    });
    const requested = new Set(ids);
    const matches = new Map<string, CatalogReference>();
    const ambiguous = new Set<string>();
    for (const item of items) {
      // MySQL collations may match more broadly than JavaScript string equality.
      // Verify the untouched historical identifier before attaching any title or link.
      if (!requested.has(item.persistentID) || !Number.isSafeInteger(item.id) || item.id <= 0) continue;
      const record = new BaseRecord(item, resource);
      if (!show.isAccessible(context.currentAdmin, record) || !show.isVisible(context.currentAdmin, record)) continue;
      if (matches.has(item.persistentID)) ambiguous.add(item.persistentID);
      matches.set(item.persistentID, {
        id: item.id,
        persistentID: item.persistentID,
        title: typeof item.title === 'string' ? item.title : null,
      });
    }
    for (const record of contentRecords) {
      const id = record.params.persistentID;
      if (!ambiguous.has(id) && matches.has(id)) record.catalogReference = matches.get(id);
    }
  } catch {
    // A title lookup must never make historical findings unavailable or imply absence.
    for (const record of records) if (record.params.catalog_type !== 'SLCBundle') delete record.catalogReference;
    response.meta.catalogRecordLookup = 'unavailable';
  }
  return response;
}

/** Reuse the verified list lookup for a native Show or read-only deletion preview. */
export async function addConstraintActionCatalogReferences(
  response: ActionResponse,
  request: ActionRequest,
  context: ActionContext,
): Promise<ActionResponse> {
  if (request.method?.toLowerCase() !== 'get') return response;
  const records = response.record ? [response.record] : response.records;
  if (!Array.isArray(records)) return response;
  await addConstraintCatalogReferences({ records, meta: {} } as ActionResponse, request, context);
  return response;
}
