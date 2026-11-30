/** Legacy catalog links may be absolute HTTP(S) or site-root-relative. Never
 * turn executable schemes, credentials, protocol-relative URLs or controls into
 * clickable links or iframe sources. Invalid values remain escaped text. */
export function safeCatalogURL(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  // eslint-disable-next-line no-control-regex -- deliberately reject ASCII controls in URLs.
  if (!text || /[\u0000-\u0020\u007f\\]/.test(text) || text.startsWith('//')) return null;
  if (!/^https?:\/\//i.test(text) && !text.startsWith('/')) return null;
  try {
    const url = new URL(text, 'https://catalog.invalid');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return text.startsWith('/') ? text : url.href;
  } catch {
    return null;
  }
}

/** Safe even inside an HTML script data block; JSON.parse preserves literal
 * text while '<' escaping prevents closing-script and comment breakouts. */
export function serializeCatalogJSON(value: unknown): string {
  return (JSON.stringify(value) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export const catalogRenderHelpers = { safeCatalogURL, serializeCatalogJSON };
