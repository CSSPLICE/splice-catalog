import { Router, type Request, type Response } from 'express';
import { In, type DataSource } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import { bundleAdminWritesEnabled } from '../admin-panel/bundle-admin-routes.js';
import { roles } from '../middleware/middleware.js';
import { uploadActor } from '../middleware/uploadAccess.js';
import { slc_bundle_catalog } from '../db/entities/SLCBundleCatalog.js';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';
import { BundleService } from '../services/BundleService.js';
import { BundleSearch, bundleExportLimit, bundleFacetFields, type BundleFilters, type BundleSort } from '../services/BundleSearch.js';
import { exportBundleRecords } from '../services/BundleExport.js';
import { bundleItemPath as itemPath, bundleReturnContext, readBundleTrail, returnFromBundleTrail } from '../services/bundleNavigation.js';
import {
  demoBook,
  demoCatalogEntry,
  demoPath,
  getDemoBundle,
  legacyDemoContentID,
} from '../services/bundlePrototypeDemo.js';
import { safeCatalogURL } from '../utils/catalogRendering.js';
import { CatalogScopeError, numericCatalogId } from '../utils/catalogSearch.js';
import { parseSearchQuery } from '../utils/searchQuery.js';
import { sendCatalogExport } from '../utils/catalogExport.js';

const catalogPath = '/bundlecatalog/';
const textParam = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 255) : '');

export function bundlesPrototypeEnabled(env = process.env) {
  return env.NODE_ENV === 'development' && env.PUBLIC_BUNDLES_PROTOTYPE === 'true';
}

export function bundlesCatalogEnabled(env = process.env) {
  return env.PUBLIC_BUNDLES_CATALOG === 'true' || bundlesPrototypeEnabled(env);
}

function filtersFor(query: Request['query']): BundleFilters {
  const type = textParam(query.type);
  if (type && type !== 'unset' && !/^type:.+/.test(type)) {
    throw new CatalogScopeError('Choose a valid Bundle type.');
  }
  return {
    query: parseSearchQuery(textParam(query.query)).query,
    type,
    platform: textParam(query.platform),
    keyword: textParam(query.keyword),
    author: textParam(query.author),
    institution: textParam(query.institution),
    natural_language: textParam(query.natural_language),
    programming_language: textParam(query.programming_language),
    features: textParam(query.features),
  };
}

function queryString(filters: Record<string, string>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
  return params.size ? `?${params}` : '';
}

function matchingDemo(filters: BundleFilters) {
  const record = demoCatalogEntry;
  const query = filters.query.toLowerCase();
  return (!filters.type || filters.type === `type:${record.type}`) &&
    (!filters.platform || record.platform_name === filters.platform) &&
    (!filters.keyword || record.keywords.includes(filters.keyword)) &&
    !filters.author && !filters.institution && !filters.natural_language && !filters.programming_language && !filters.features &&
    (!query || [record.title, record.description, ...record.keywords].some((value) => value.toLowerCase().includes(query)))
    ? record : undefined;
}

function catalogBack(value: unknown) {
  const url = safeCatalogURL(value);
  return url?.startsWith(`${catalogPath}?`) ? url : catalogPath;
}

type Snapshot = NonNullable<Awaited<ReturnType<BundleService['getPublicBundle']>>>;
type ContentRecord = Pick<slc_item_catalog, 'id' | 'persistentID' | 'title' | 'features'>;
type ContentsLink = {
  title: string;
  type: string;
  href: string;
  childrenURL: string | null;
  featureLabel?: string;
  icon?: string;
};

function contentLink(item: ContentRecord, demo = false): ContentsLink {
  const features = item.features ?? [];
  let featureLabel = features[0] || 'Learning content';
  if (features.some((feature) => /visualization/i.test(feature))) featureLabel = 'Visualization';
  else if (features.some((feature) => /exercise|question/i.test(feature))) featureLabel = 'Exercise';
  else if (features.some((feature) => /presentation/i.test(feature))) featureLabel = 'Presentation';
  return {
    title: item.title?.trim() || item.persistentID,
    type: 'resource',
    href: `/catalog/item/${item.id}${demo ? '?bundleDemo=1' : ''}`,
    childrenURL: null,
    featureLabel,
    icon: featureLabel === 'Visualization' ? 'visualization' : featureLabel === 'Exercise' ? 'exercise' : 'resource',
  };
}

function publicContents(snapshot: Snapshot, content: Map<string, ContentRecord>) {
  return snapshot.contains.flatMap<ContentsLink>(({ issue, target }) => {
    if (issue || !target) return [];
    const title = target.title?.trim() || target.persistentID;
    if (target.catalog === 'SLCItem') {
      const item = content.get(target.persistentID);
      return item?.id === target.id ? [contentLink(item)] : [];
    }
    const href = itemPath(target.id);
    return [
      {
        title,
        type: snapshot.bundle.type === 'book' ? 'chapter' : 'section',
        href,
        childrenURL: snapshot.expandable.has(target.id) ? `${href}/contents` : null,
      },
    ];
  });
}

export function createBundleCatalogRouter(
  db: DataSource = AppDataSource,
  search = new BundleSearch(db),
  showDemo = bundlesPrototypeEnabled(),
  writes = db === AppDataSource && bundleAdminWritesEnabled(),
) {
  const router = Router();
  const bundles = new BundleService(db);

  async function resolveContent(ids: readonly string[]) {
    const exact = new Set(ids);
    const rows = exact.size
      ? await db.getRepository(slc_item_catalog).find({
          where: { persistentID: In([...exact]) },
          select: { id: true, persistentID: true, title: true, features: true },
        })
      : [];
    return new Map(rows.filter(({ persistentID }) => exact.has(persistentID)).map((row) => [row.persistentID, row]));
  }

  async function demoContents(record: NonNullable<ReturnType<typeof getDemoBundle>>) {
    const items = await resolveContent(record.contentIDs);
    return [
      ...record.children,
      ...record.contentIDs.flatMap((id) => {
        const item = items.get(id);
        return item ? [contentLink(item, true)] : [];
      }),
    ];
  }

  async function pageTrail(req: Request, href: string, title: string, demo = false) {
    const trail = await readBundleTrail(req.query.bundleTrail, db, demo);
    return trail.at(-1)?.href === href ? trail : [{ href, title }];
  }

  function get(path: string, handler: (req: Request, res: Response) => Promise<unknown>) {
    router.get(path, (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      void handler(req, res).catch(next);
    });
  }

  get('/', async (req, res) => {
    const filters = filtersFor(req.query);
    const sort = sortFor(req.query);
    const requestedSize = numericCatalogId(req.query.itemsPerPage);
    const pageSize = requestedSize && [10, 25, 50, 100].includes(requestedSize) ? requestedSize : 25;
    let page = Math.min(numericCatalogId(req.query.page) ?? 1, Math.ceil(bundleExportLimit / pageSize) + 1);
    const [catalogCount, facets] = await Promise.all([db.getRepository(slc_bundle_catalog).count(), search.facetChoices()]);
    let result = await search.page(filters, sort, page, pageSize);
    const exportLimited = result.totalHits > bundleExportLimit;
    const demo = showDemo && !exportLimited ? matchingDemo(filters) : undefined;
    const matched = Math.min(result.totalHits, bundleExportLimit);
    const resultCount = matched + (demo ? 1 : 0);
    const lastPage = Math.max(1, Math.ceil(resultCount / pageSize));
    if (page > lastPage) {
      page = lastPage;
      result = await search.page(filters, sort, page, pageSize);
    }
    const choices = (field: string, extra: string[]) =>
      [...new Set([...Object.keys(facets[field] ?? {}), ...extra].filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const filterChoices = Object.fromEntries(Object.entries(bundleFacetFields).map(([param, field]) => [param,
      choices(field, [filters[param as keyof typeof bundleFacetFields], ...(showDemo && param === 'keyword' ? demoCatalogEntry.keywords : [])]),
    ]));
    if (showDemo) filterChoices.platform = choices('platform_name', [filters.platform, demoCatalogEntry.platform_name]);
    const items = await search.rows(result.hits);
    const criteria = queryString({ ...filters, sort });
    return res.render('pages/bundlecatalog', {
      title: 'Bundles Catalog',
      items,
      canManageBundles: writes && uploadActor(req)?.roles.includes(roles.admin) === true,
      catalogReturnTo: req.originalUrl,
      total: catalogCount,
      matched,
      exportLimited,
      resultCount,
      page,
      pageSize,
      sort,
      hasDemonstration: Boolean(demo),
      demonstration: page === lastPage ? demo : undefined,
      filters,
      typeChoices: choices('type', [showDemo ? demoCatalogEntry.type : '', filters.type.startsWith('type:') ? filters.type.slice(5) : '']),
      filterChoices,
      downloadURL: `${catalogPath}download${criteria}`,
      matchingURL: `${catalogPath}matches${criteria}`,
      platformURL: (platform: string) => catalogPath + queryString({ ...filters, sort, platform }),
      keywordURL: (keyword: string) => catalogPath + queryString({ ...filters, sort, keyword }),
    });
  });

  function download(req: Request, res: Response, scope: { id: number } | { selection?: number[] } = {}) {
    return sendCatalogExport(res, 'bundles-catalog.json', (write) => db.transaction('REPEATABLE READ', async (manager) => {
      const matches = 'id' in scope ? [scope.id] :
        await search.matchingIds(manager, filtersFor(req.query), sortFor(req.query), scope.selection);
      for await (const record of exportBundleRecords(manager, matches)) await write(record);
    }));
  }

  get('/download', (req, res) => download(req, res));
  router.post('/download', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!res.locals.user || !res.locals.isAdmin) return res.sendStatus(403);
    const ids: unknown = req.body?.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > bundleExportLimit ||
        new Set(ids).size !== ids.length || ids.some((id) => typeof id !== 'number' || numericCatalogId(id) === null)) {
      return res.status(400).send('Supply up to 5,000 distinct Bundle IDs.');
    }
    void download(req, res, { selection: ids }).catch(next);
  });
  get('/item/:id/download', (req, res) => {
    const id = numericCatalogId(req.params.id);
    if (id === null) return Promise.resolve(res.status(404).send('Bundle not found.'));
    return download(req, res, { id });
  });

  get('/matches', async (req, res) => {
    if (!res.locals.user || !res.locals.isAdmin) return res.sendStatus(403);
    const matches = await db.transaction('REPEATABLE READ', async (manager) => {
      const ids = await search.matchingIds(manager, filtersFor(req.query), sortFor(req.query));
      const titles = new Map<number, string>();
      for (let offset = 0; offset < ids.length; offset += 250) {
        const rows = await manager.getRepository(slc_bundle_catalog).find({
          where: { id: In(ids.slice(offset, offset + 250)) }, select: { id: true, title: true },
        });
        for (const { id, title } of rows) titles.set(id, title.slice(0, 160));
      }
      return ids.map((id) => ({ id, title: titles.get(id) }));
    });
    return res.json(matches);
  });

  function sortFor(query: Request['query']): BundleSort {
    return query.sort === 'title:asc' || query.sort === 'title:desc' ? query.sort : '';
  }

  router.use((error: unknown, req: Request, res: Response, next: import('express').NextFunction) => {
    if (res.headersSent || res.destroyed ||
        (!['/', '/download', '/matches'].includes(req.path) && !/^\/item\/[^/]+\/download\/?$/.test(req.path))) return next(error);
    if (error instanceof CatalogScopeError) return res.status(error.status).send(error.message);
    console.error('Bundle search request failed:', error);
    return res.status(503).send('Bundle search is temporarily unavailable. Retry this URL to keep your filters.');
  });

  async function item(req: Request, res: Response, fragment: boolean) {
    const id = numericCatalogId(req.params.id);
    if (id === null) return res.status(404).send('Bundle not found.');
    const snapshot = await bundles.getPublicBundle(id);
    if (!snapshot) return res.status(404).send('Bundle not found.');
    const content = await resolveContent(
      snapshot.contains.flatMap(({ target }) => (target?.catalog === 'SLCItem' ? [target.persistentID] : [])),
    );
    const children = publicContents(snapshot, content);
    if (fragment) return res.render('partials/bundle-contents', { children, demo: false });
    const { bundle, appearsIn } = snapshot;
    const bundleTrail = await pageTrail(req, itemPath(id), bundle.title);
    const parentTrail = bundleTrail.slice(0, -1);
    const bundleReturn = returnFromBundleTrail(parentTrail, req.query.bundleOrigin, req.query.bundleReturnView);
    return res.render('pages/bundle-item', {
      title: bundle.title,
      bundleTrail,
      bundleReturn,
      entry: bundle,
      children,
      parents: appearsIn.map(({ id: parentId, title, type }) => ({ href: itemPath(parentId), title, type })),
      resourceURL: safeCatalogURL(bundle.url),
      downloadURL: `${itemPath(id)}/download`,
      licenseURL: safeCatalogURL(bundle.license),
      catalogURL: catalogBack(req.query.returnTo),
      demo: false,
      related: [],
      supportedScopes: [],
      companionReturn: null,
      hasDeclaredContent: false,
    });
  }

  get('/item/:id', (req, res) => item(req, res, false));
  get('/item/:id/contents', (req, res) => item(req, res, true));
  if (!showDemo) return router;

  get('/demo', async (_req, res) => res.redirect(demoPath + demoBook));
  get('/demo/:slug/contents', async (req, res) => {
    const record = getDemoBundle(req.params.slug);
    if (!record) return res.status(404).send('Demonstration entry not found.');
    return res.render('partials/bundle-contents', { children: await demoContents(record), demo: true });
  });
  get('/demo/:slug', async (req, res) => {
    const record = getDemoBundle(req.params.slug);
    if (!record) {
      const legacyID = legacyDemoContentID(req.params.slug);
      const item = legacyID ? (await resolveContent([legacyID])).get(legacyID) : undefined;
      return item ? res.redirect(contentLink(item, true).href) : res.status(404).send('Demonstration entry not found.');
    }
    return res.render('pages/bundle-item', {
      ...record,
      children: await demoContents(record),
      title: record.entry.title,
      companionReturn: await bundleReturnContext(
        { ...req.query, bundleView: req.query.bundleReturnView },
        record.supportedScopes,
        db,
        true,
      ),
      bundleTrail: await pageTrail(req, demoPath + req.params.slug, record.entry.title, true),
      resourceURL: null,
      licenseURL: null,
      catalogURL: catalogBack(req.query.returnTo),
      demo: true,
      hasDeclaredContent: record.contentIDs.length > 0,
      demoRoot: req.params.slug === demoBook ? null : demoPath + demoBook,
    });
  });

  return router;
}
