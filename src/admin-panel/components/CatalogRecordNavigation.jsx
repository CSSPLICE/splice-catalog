import { catalogs } from './AdminNavigation';

/** Shared route construction for opt-in catalog lists only. Both public routes
 * use the numeric entity ID, never the SLC persistentID primary key. */
export function catalogRecordDestinations(resource, record) {
  if (!resource.listProperties.some((property) => property.custom?.spliceList)) return null;
  const catalog = catalogs.find(({ id }) => id === resource.id);
  const id = String(record.params.id ?? '');
  if (!catalog || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
  const detail = `${catalog.href.replace(/\/$/, '')}/item/${encodeURIComponent(id)}`;
  return { detail, edit: `${detail}/edit?${new URLSearchParams({ returnTo: detail })}` };
}

export function httpURL(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname ? url.href : null;
  } catch {
    return null;
  }
}
