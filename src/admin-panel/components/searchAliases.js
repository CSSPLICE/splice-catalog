export function isSearchAliasList(resource) {
  return (
    resource?.id === 'SearchAlias' && resource.listProperties?.some((property) => property.custom?.spliceSearchAliases)
  );
}

/** tinyint stores 0/1. Never infer activity from truthiness or coerce unexpected values. */
export function aliasStatus(value) {
  if (value === 1) return { label: 'Active', tone: 'active' };
  if (value === 0) return { label: 'Inactive', tone: 'inactive' };
  return { label: value === null || value === undefined ? 'Not recorded' : 'Unknown', tone: 'unknown' };
}

export function aliasText(value) {
  if (value === null || value === undefined || value === '') return '—';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}
