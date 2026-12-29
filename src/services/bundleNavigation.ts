import type { DataSource } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import { BundleService, isBundlePersistentID } from './BundleService.js';
import { demoContentParents, demoPath, getDemoBundle } from './bundlePrototypeDemo.js';

type BundleLink = { href: string; title: string };

export const bundleItemPath = (id: number) => `/bundlecatalog/item/${id}`;

export function bundleTrailURL(path: string, trail: readonly BundleLink[], view?: string) {
  const params = new URLSearchParams();
  for (const parent of trail) params.append('bundleTrail', parent.href);
  if (view) params.set('bundleView', view);
  return params.size ? `${path}?${params}` : path;
}

function bundlePath(value: unknown) {
  if (typeof value !== 'string' || value.length > 120 || /\s/.test(value)) return null;
  const real = /^\/bundlecatalog\/item\/([1-9]\d*)$/.exec(value);
  if (real && Number.isSafeInteger(Number(real[1]))) return { href: value, id: Number(real[1]) };
  const demo = /^\/bundlecatalog\/demo\/([a-z0-9-]+)$/.exec(value);
  return demo ? { href: value, slug: demo[1] } : null;
}

// Every hop must be an immediate declared relationship in one graph. The client supplies paths, never link labels.
export async function readBundleTrail(value: unknown, db: DataSource = AppDataSource, demo = false): Promise<BundleLink[]> {
  const paths = Array.isArray(value) ? value : [value];
  if (!paths.length || paths.length > 3) return [];
  const parsed = paths.map(bundlePath);
  if (parsed.some((path) => !path || Boolean(path.slug) !== demo) || new Set(paths).size !== paths.length) return [];

  const service = new BundleService(db);
  const entries = await Promise.all(
    parsed.map(async (path) => {
      if (!path) return null;
      if (path.slug) {
        const demo = getDemoBundle(path.slug);
        return demo && { href: path.href, title: demo.entry.title, parents: demo.parents.map(({ href }) => href) };
      }
      const stored = await service.getBundleById(path.id!);
      return (
        stored && {
          href: path.href,
          title: stored.bundle.title,
          parents: stored.appearsIn.map(({ id }) => bundleItemPath(id)),
        }
      );
    }),
  );
  const trail: BundleLink[] = [];
  for (const entry of entries) {
    if (!entry || (trail.length && !entry.parents.includes(trail.at(-1)!.href))) return [];
    trail.push({ href: entry.href, title: entry.title });
  }
  return trail;
}

export async function contentBundleNavigation(
  persistentID: string,
  query: Record<string, unknown>,
  db = AppDataSource,
  allowDemo = false,
) {
  const declared = isBundlePersistentID(persistentID)
    ? await new BundleService(db).getAppearsIn('SLCItem', persistentID)
    : [];
  const demo = allowDemo && query.bundleDemo === '1';
  const parents = [
    ...declared.map(({ id, title }) => ({ title, href: bundleItemPath(id), synthetic: false })),
    ...(demo ? demoContentParents(persistentID).map(({ title, href }) => ({ title, href, synthetic: true })) : []),
  ];
  return { parents, context: await bundleReturnContext(query, parents, db, demo) };
}

// The final structural hop must be a scope that actually links to this destination.
export async function bundleReturnContext(
  query: Record<string, unknown>,
  sources: readonly BundleLink[],
  db: DataSource,
  demo = false,
) {
  if (!sources.length || !query.bundleOrigin) return null;
  const trail = await readBundleTrail(query.bundleTrail, db, demo);
  const scope = trail.at(-1);
  if (!scope || !sources.some(({ href }) => href === scope.href)) return null;
  return returnFromBundleTrail(trail, query.bundleOrigin, query.bundleView);
}

export function returnFromBundleTrail(trail: BundleLink[], originPath: unknown, viewKey: unknown) {
  const origin = trail.findIndex(({ href }) => href === originPath);
  if (origin < 0) return null;

  const restoreKey =
    typeof viewKey === 'string' && /^[a-f0-9-]{36}$/.test(viewKey) ? viewKey : undefined;
  return {
    trail,
    title: trail[origin].title,
    href: bundleTrailURL(trail[origin].href, trail.slice(0, origin + 1), restoreKey),
    ancestorLinks: trail.map((entry, index) => ({
      ...entry,
      href: bundleTrailURL(entry.href, trail.slice(0, index + 1)),
    })),
  };
}
