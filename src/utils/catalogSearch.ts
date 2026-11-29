import { parseSearchQuery } from './searchQuery.js';

export const FILTER_FIELDS = [
  { key: 'keywords', label: 'Keywords', itemField: 'keywords', type: 'ontology' },
  { key: 'features', label: 'Features', itemField: 'features', type: 'flat' },
  { key: 'tools', label: 'Tools', itemField: 'platform_name', type: 'flat' },
  { key: 'natural_language', label: 'Natural Language', itemField: 'natural_language', type: 'flat' },
  { key: 'programming_language', label: 'Programming Language', itemField: 'programming_language', type: 'flat' },
  { key: 'institution', label: 'Institution', itemField: 'institution', type: 'flat' },
] as const;

export type CatalogRecord = Record<string, unknown>;
export type OntologyNode = { id?: number; label: string; children: OntologyNode[] };
export type CatalogCriteria = { query: string; selectedFilters: Record<string, string[]>; keyword: string };

export class CatalogScopeError extends Error {
  constructor(
    message: string,
    public readonly status = 400,
  ) {
    super(message);
  }
}

/** Parse request parameters, never arbitrary database/search predicates. Pagination is deliberately ignored. */
export function parseCatalogCriteria(parameters: Record<string, unknown>): CatalogCriteria {
  const allowed = new Set<string>([
    ...FILTER_FIELDS.map((field) => field.key),
    'tool',
    'query',
    'terms',
    'keyword',
    'page',
    'itemsPerPage',
    'source',
  ]);
  for (const key of Object.keys(parameters)) {
    if (!allowed.has(key)) throw new CatalogScopeError('Unknown catalog search parameter.');
  }
  const parsed = parseSearchQuery(parameters.query !== undefined ? parameters.query : parameters.terms);
  if (parsed.error) throw new CatalogScopeError(parsed.error);
  if (parameters.query !== undefined && parameters.terms !== undefined) {
    const terms = parseSearchQuery(parameters.terms);
    if (terms.error || terms.query !== parsed.query) throw new CatalogScopeError('Conflicting search queries.');
  }
  const values = (raw: unknown): string[] => {
    if (raw === undefined) return [];
    // Repeated URL parameters preserve literal labels. Retain legacy comma-separated scalar parameters.
    const entries = typeof raw === 'string' ? raw.split(',') : raw;
    if (
      !Array.isArray(entries) ||
      !entries.length ||
      entries.length > 100 ||
      entries.some((entry) => typeof entry !== 'string' || !entry.trim() || entry.length > 500)
    ) {
      throw new CatalogScopeError('Filters must contain nonempty text values (at most 100 per parameter).');
    }
    return [...new Set(entries.map((entry: string) => entry.trim()))];
  };
  const selectedFilters = Object.fromEntries(
    FILTER_FIELDS.map((field) => [
      field.key,
      [...new Set([...values(parameters[field.key]), ...(field.key === 'tools' ? values(parameters.tool) : [])])],
    ]),
  );
  const keyword = parameters.keyword;
  if (keyword !== undefined && (typeof keyword !== 'string' || !keyword.trim() || keyword.length > 500)) {
    throw new CatalogScopeError('Clicked keyword must be nonempty text.');
  }
  return { query: parsed.query, selectedFilters, keyword: typeof keyword === 'string' ? keyword.trim() : '' };
}

/** The interactive catalog's legacy comma/semicolon parsing, including JSON keyword lists. */
export function catalogFieldValues(raw: unknown, keywords = false): string[] {
  if (!raw) return [];
  if (Array.isArray(raw))
    return raw
      .map(String)
      .map((value) => value.trim())
      .filter(Boolean);
  const text = String(raw).trim();
  if (keywords && text.startsWith('[') && text.endsWith(']')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return catalogFieldValues(parsed);
    } catch {
      /* Retain the existing legacy-string fallback. */
    }
  }
  return text
    .split(/[;,]/)
    .map((value) => value.trim())
    .filter(Boolean);
}

export function normalizeCatalogItem(item: object): CatalogRecord {
  const normalized = { ...item } as CatalogRecord;
  for (const field of ['keywords', 'features', 'author', 'institution', 'natural_language', 'programming_language']) {
    normalized[field] = catalogFieldValues(normalized[field], field === 'keywords');
  }
  return normalized;
}

/** One predicate for rendered results, interactive results and future deletion scopes. */
export function filterCatalogItems(items: CatalogRecord[], criteria: CatalogCriteria, tree: OntologyNode[] = []) {
  const descendants = new Map<string, string[]>();
  const indexNode = (node: OntologyNode): string[] => {
    const labels = [node.label, ...node.children.flatMap(indexNode)];
    descendants.set(node.label, labels);
    return labels;
  };
  tree.forEach(indexNode);
  return items.filter(
    (item) =>
      FILTER_FIELDS.every((field) => {
        const selected = criteria.selectedFilters[field.key];
        const matches =
          field.key === 'keywords' ? selected.flatMap((value) => descendants.get(value) || [value]) : selected;
        return !matches.length || matches.some((value) => catalogFieldValues(item[field.itemField]).includes(value));
      }) &&
      (!criteria.keyword ||
        catalogFieldValues(item.keywords, true).some(
          (value) => value.toLowerCase() === criteria.keyword.toLowerCase(),
        )),
  );
}

export function numericCatalogId(value: unknown): number | null {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^\d+$/.test(String(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Stable comparison of indexed data with its MySQL source; arrays retain their search-significant order. */
export function catalogFingerprint(value: unknown): string {
  const canonical = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(canonical);
    if (entry && typeof entry === 'object')
      return Object.fromEntries(
        Object.entries(entry)
          .filter(([, value]) => value !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => [key, canonical(value)]),
      );
    return entry;
  };
  return JSON.stringify(canonical(value));
}
