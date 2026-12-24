/* global URLSearchParams */
export function isValidationJobList(resource) {
  return (
    resource?.id === 'ValidationJob' &&
    resource.listProperties?.some((property) => property.custom?.spliceValidationJobs)
  );
}

export function jobCatalogName(value) {
  const names = { SLCItem: 'Content', SLCToolsCatalog: 'Tools', DatasetCatalog: 'Dataset', SLCBundle: 'Bundles', mixed: 'Mixed' };
  return typeof value === 'string' && value.trim()
    ? Object.hasOwn(names, value)
      ? names[value]
      : value
    : 'Mixed or unspecified';
}

export function jobStatusTone(value) {
  return ['complete', 'failed', 'processing'].includes(value) ? value : 'other';
}

export function jobRecordLinks(record) {
  const id = String(record.params.id ?? record.id);
  return {
    findings: `/admin/resources/ValidationJobConstraint?${new URLSearchParams({ 'filters.job_id': id })}`,
    review: `/review/${encodeURIComponent(id)}`,
  };
}

export function jobNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '—';
}
