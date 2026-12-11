/** Only public catalog destinations are valid editor return locations. Keep
 * their query/hash intact so existing search/filter/page state can be restored. */
export function catalogReturnPath(value: unknown, catalog: 'content' | 'tools' | 'datasets' = 'content'): string {
  const base = catalog === 'tools' ? '/toolcatalog' : catalog === 'datasets' ? '/datasetcatalog' : '/catalog';
  const fallback = base;
  if (typeof value !== 'string' || value.length > 8192 || !value.startsWith('/') || /[\\\r\n\t]/.test(value)) {
    return fallback;
  }
  try {
    const url = new URL(value, 'https://catalog.invalid');
    if (url.origin !== 'https://catalog.invalid') return fallback;
    const collection = catalog === 'content' ? /^\/(?:catalog|search)\/?$/ : new RegExp(`^${base}/?$`);
    if (!collection.test(url.pathname)) {
      const match = new RegExp(`^${base}/item/(\\d+)/?$`).exec(url.pathname);
      if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) <= 0) return fallback;
    }
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

/** A detail-page backlink may return only to its own public collection. */
export function catalogCollectionReturnPath(
  value: unknown,
  catalog: 'content' | 'tools' | 'datasets' = 'content',
): string {
  const base = catalog === 'tools' ? '/toolcatalog' : catalog === 'datasets' ? '/datasetcatalog' : '/catalog';
  const safe = catalogReturnPath(value, catalog);
  const path = new URL(safe, 'https://catalog.invalid').pathname;
  const collection = catalog === 'content' ? /^\/(?:catalog|search)\/?$/ : new RegExp(`^${base}/?$`);
  return collection.test(path) ? safe : base;
}
