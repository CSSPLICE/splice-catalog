/* global AbortController, clearTimeout, fetch, setTimeout */
/** Only these redesigned resources may call public individual deletion routes. */
export const catalogDescriptors = Object.freeze({
  slc_item_catalog: Object.freeze({
    endpoint: '/catalog/',
    name: 'Content Catalog',
    nameFields: ['title'],
    warning: 'This permanently deletes this record from the catalog and search index. This action cannot be undone.',
  }),
  slc_tools_catalog: Object.freeze({
    endpoint: '/toolcatalog/',
    name: 'Tools Catalog',
    nameFields: ['platform_name'],
    warning: 'This permanently deletes this record from the catalog. This action cannot be undone.',
  }),
  dataset_catalog: Object.freeze({
    endpoint: '/datasetcatalog/',
    name: 'Dataset Catalog',
    nameFields: ['title', 'dataset_name'],
    warning: 'This permanently deletes this record from the catalog. This action cannot be undone.',
  }),
  slc_bundle_catalog: Object.freeze({ name: 'Bundles Catalog', nameFields: ['title'] }),
});

export function catalogDescriptor(resource) {
  return resource?.listProperties?.some((property) => property.custom?.spliceList) &&
    Object.hasOwn(catalogDescriptors, resource.id)
    ? catalogDescriptors[resource.id]
    : null;
}

export function numericRecordId(value) {
  if (!['string', 'number'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

export function deletionTarget(resource, record) {
  const descriptor = catalogDescriptor(resource);
  const id = numericRecordId(record?.params?.id);
  if (!descriptor?.endpoint || id === null) return null;
  const name = descriptor.nameFields.map((field) => record.params[field]).find((value) => value?.trim?.());
  return Object.freeze({
    resourceId: resource.id,
    id,
    title: name?.trim() || `${descriptor.name === 'Dataset Catalog' ? 'Dataset' : 'Record'} #${id}`,
    platform:
      resource.id === 'slc_item_catalog'
        ? record.params.platform_name?.trim() || ''
        : resource.id === 'dataset_catalog'
          ? record.params.platform?.trim() || ''
          : '',
    warning: descriptor.warning,
  });
}

export function uncertainDeletion() {
  return {
    kind: 'uncertain',
    heading: 'Deletion could not be confirmed',
    message:
      'The request may have completed. Review current records before any further attempt. No deletion request will be retried automatically.',
  };
}

/** HTTP errors can still describe a committed deletion. Never infer a rollback from status alone. */
export function classifyDeletion(response, data, target) {
  const message = typeof data?.message === 'string' ? data.message : null;
  if (data?.success === true || data?.deleted === true) {
    if (data.id !== target.id) return uncertainDeletion();
    if (response.ok && data.success === true && data.deleted === true)
      return { kind: 'deleted', heading: 'Record deleted successfully', message: message || 'The record was deleted.' };
    if (
      target.resourceId === 'slc_item_catalog' &&
      response.status === 502 &&
      data.success === false &&
      data.deleted === true
    )
      return {
        kind: 'partial',
        heading: 'Record deleted; search cleanup needs attention',
        message:
          'Database deletion succeeded, but search-index cleanup could not be confirmed. Contact an administrator for targeted search cleanup. Do not repeat deletion.',
      };
    return uncertainDeletion();
  }
  if (response.status === 401 || response.status === 403)
    return {
      kind: 'rejected',
      heading: 'Deletion was not authorized',
      message:
        message ||
        (response.status === 401
          ? 'Sign in as an administrator before deleting catalog records.'
          : 'Reload the page and verify administrator access and the application origin before trying again.'),
    };
  if (data?.success === false && response.status === 404)
    return {
      kind: 'absent',
      heading: 'Record no longer exists',
      message: message || 'Refresh the list to review records.',
    };
  if (
    data?.success === false &&
    (response.status === 400 ||
      (response.status === 409 && target.resourceId !== 'slc_item_catalog') ||
      (response.status === 503 && message?.startsWith('Catalog deletion is unavailable:')))
  )
    return { kind: 'rejected', heading: 'Record could not be deleted', message: message || 'Deletion was rejected.' };
  return { ...uncertainDeletion(), message: [message, uncertainDeletion().message].filter(Boolean).join(' ') };
}

export async function deleteCatalogRecord(target, transport = fetch) {
  if (!Object.hasOwn(catalogDescriptors, target?.resourceId) || !catalogDescriptors[target.resourceId].endpoint || numericRecordId(target.id) !== target.id)
    throw new Error('Invalid catalog deletion target');
  const controller = new AbortController();
  // A timeout only ends our wait. It never proves the server stopped or permits an automatic replay.
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await transport(catalogDescriptors[target.resourceId].endpoint + encodeURIComponent(target.id), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'X-SPLICE-CSRF': '1' },
      body: '{}',
    });
    return classifyDeletion(response, await response.json().catch(() => null), target);
  } catch {
    return uncertainDeletion();
  } finally {
    clearTimeout(timeout);
  }
}
