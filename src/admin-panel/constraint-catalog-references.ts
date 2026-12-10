import { BaseRecord, type ActionContext, type ActionRequest, type ActionResponse, type RecordJSON } from 'adminjs';
import { In } from 'typeorm';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';

// Match the native AdminJS list hard limit. The shared UI offers up to 100 rows.
const MAX_PAGE_RECORDS = 500;
type CatalogReference = { id: number; persistentID: string; title: string | null };
type ConstraintRecord = RecordJSON & { catalogReference?: CatalogReference };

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
  try {
    if (records.length > MAX_PAGE_RECORDS) throw new Error('Page exceeds native list limit');
    const resource = context._admin.findResource('slc_item_catalog');
    const list = resource.decorate().actions.list;
    const show = resource.decorate().actions.show;
    if (!list?.isAccessible(context.currentAdmin) || !show) {
      response.meta.catalogRecordLookup = 'restricted';
      return response;
    }
    const ids = [
      ...new Set(
        records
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
    for (const record of records) {
      const id = record.params.persistentID;
      if (!ambiguous.has(id) && matches.has(id)) record.catalogReference = matches.get(id);
    }
  } catch {
    // A title lookup must never make historical findings unavailable or imply absence.
    for (const record of records) delete record.catalogReference;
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
