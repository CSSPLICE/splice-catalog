export function isValidationConstraintList(resource) {
  return (
    resource?.id === 'ValidationJobConstraint' &&
    resource.listProperties?.some((property) => property.custom?.spliceValidationConstraints)
  );
}

export function storedText(value) {
  if (value === undefined || value === null || value === '') return '—';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function propertyLabel(value) {
  if (typeof value !== 'string' || !value.trim()) return storedText(value);
  const words = value
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .replace(/\b(id|url|uri|doi)\b/gi, (word) => word.toUpperCase())
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Interpret presentation shapes only; never fill in a missing severity from engine defaults. */
export function constraintFindings(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object') value = parsed;
    } catch {
      /* A legacy message is still useful verbatim. */
    }
  }
  if (value === undefined || value === null || value === '') return [];
  const rich = (entry) =>
    entry &&
    typeof entry === 'object' &&
    !Array.isArray(entry) &&
    (Object.hasOwn(entry, 'message') || Object.hasOwn(entry, 'severity'));
  const entries = rich(value) || typeof value !== 'object' ? [['', value]] : Object.entries(value);
  return entries.map(([key, entry]) => {
    const severity = rich(entry) ? entry.severity : undefined;
    const message = rich(entry) ? entry.message : entry;
    return {
      key,
      message: storedText(message),
      messageMissing: message === undefined || message === null || message === '',
      severityMissing: severity === undefined || severity === null || severity === '',
      severity: storedText(severity),
      tone: ['heavy-warning', 'light-warning'].includes(severity)
        ? 'warning'
        : ['error', 'warning', 'notice'].includes(severity) ? severity : 'unknown',
    };
  });
}

export function constraintJobLinks(record) {
  const id = record.params.job_id;
  if (typeof id !== 'string' || !id.trim()) return null;
  return {
    id,
    show: `/admin/resources/ValidationJob/records/${encodeURIComponent(id)}/show`,
    review: `/review/${encodeURIComponent(id)}`,
  };
}

/** Link only when page metadata verifies the exact historical reference and numeric Content ID. */
export function constraintRecordPresentation(record) {
  const id = record.params.persistentID;
  if (typeof id !== 'string' || !id.trim()) return { text: 'Unknown record', title: '', href: null };
  const reference = record.catalogReference;
  const bundle = record.params.catalog_type === 'SLCBundle';
  const verified = reference?.persistentID === id && Number.isSafeInteger(reference.id) && reference.id > 0 &&
    bundle === (reference.catalog === 'SLCBundle');
  const fallback = id.length > 64 ? `${id.slice(0, 42)}…${id.slice(-18)}` : id;
  return {
    text: verified && typeof reference.title === 'string' && reference.title.trim() ? reference.title : fallback,
    title: id,
    href: verified ? `/admin/resources/${bundle ? 'slc_bundle_catalog' : 'slc_item_catalog'}/records/${reference.id}/show` : null,
  };
}
