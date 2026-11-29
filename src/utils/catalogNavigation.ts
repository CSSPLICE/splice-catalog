/** Only public catalog destinations are valid editor return locations. Keep
 * their query/hash intact so existing search/filter/page state can be restored. */
export function catalogReturnPath(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192 || !value.startsWith('/') || /[\\\r\n\t]/.test(value)) {
    return '/catalog';
  }
  try {
    const url = new URL(value, 'https://catalog.invalid');
    if (url.origin !== 'https://catalog.invalid') return '/catalog';
    if (!/^\/(?:catalog|search)\/?$/.test(url.pathname)) {
      const match = /^\/catalog\/item\/(\d+)\/?$/.exec(url.pathname);
      if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) <= 0) return '/catalog';
    }
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return '/catalog';
  }
}
