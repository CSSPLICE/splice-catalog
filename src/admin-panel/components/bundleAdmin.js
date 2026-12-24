/* global AbortSignal, fetch */
export const bundleResourceId = 'slc_bundle_catalog';
export const bundleListPath = '/admin/resources/slc_bundle_catalog';

export function bundleRecordPath(id, action = 'show') {
  return `${bundleListPath}/records/${encodeURIComponent(id)}/${action}`;
}

export function bundleFindingsPath(persistentID) {
  const query = new URLSearchParams({ 'filters.catalog_type': 'SLCBundle', 'filters.persistentID': persistentID });
  return `/admin/resources/ValidationJobConstraint?${query}`;
}

export async function bundleRequest(path, body) {
  const response = await fetch(`/admin/bundles${path}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    ...(body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-SPLICE-CSRF': '1' },
          body: JSON.stringify(body),
        }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || 'The Bundle request could not be completed.');
    error.status = response.status;
    error.findings = data.findings;
    throw error;
  }
  return data;
}
