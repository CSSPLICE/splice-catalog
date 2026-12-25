import { Router, type Request, type Response } from 'express';
import { In, type DataSource } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import { slc_bundle_catalog } from '../db/entities/SLCBundleCatalog.js';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';
import { BundleService } from '../services/BundleService.js';
import { bundleItemPath as itemPath, bundleReturnContext, readBundleTrail } from '../services/bundleNavigation.js';
import {
  demoBook,
  demoCatalogEntry,
  demoPath,
  getDemoBundle,
  legacyDemoContentID,
} from '../services/bundlePrototypeDemo.js';
import { safeCatalogURL } from '../utils/catalogRendering.js';
import { numericCatalogId } from '../utils/catalogSearch.js';

const catalogPath = '/bundlecatalog/';
const textParam = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 255) : '');

export function bundlesPrototypeEnabled(env = process.env) {
  return env.NODE_ENV === 'development' && env.PUBLIC_BUNDLES_PROTOTYPE === 'true';
}

function filtersFor(query: Request['query']) {
  return {
    query: textParam(query.query),
    type: textParam(query.type),
    platform: textParam(query.platform),
    keyword: textParam(query.keyword),
  };
}

function queryString(filters: ReturnType<typeof filtersFor>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
  return params.size ? `?${params}` : '';
}

type CatalogMetadata = Pick<slc_bundle_catalog, 'title' | 'type' | 'description' | 'platform_name' | 'keywords'>;

function catalogResults<T extends CatalogMetadata>(records: T[], filters: ReturnType<typeof filtersFor>) {
  const query = filters.query.toLowerCase();
  return records.filter((record) => {
    const typeMatches = !filters.type || filters.type === (record.type?.trim() ? `type:${record.type}` : 'unset');
    return (
      typeMatches &&
      (!filters.platform || record.platform_name === filters.platform) &&
      (!filters.keyword || record.keywords?.includes(filters.keyword)) &&
      (!query ||
        [record.title, record.description, ...(record.keywords ?? [])].some((value) =>
          value?.toLowerCase().includes(query),
        ))
    );
  });
}

function choices(values: (string | null)[]) {
  return [...new Set(values.filter((value): value is string => !!value?.trim()))].sort((a, b) => a.localeCompare(b));
}

function catalogBack(value: unknown) {
  const url = safeCatalogURL(value);
  return url?.startsWith(`${catalogPath}?`) ? url : catalogPath;
}

type Snapshot = NonNullable<Awaited<ReturnType<BundleService['getBundleById']>>>;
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
        childrenURL: `${href}/contents`,
      },
    ];
  });
}

export function createBundleCatalogRouter(db: DataSource = AppDataSource) {
  const router = Router();
  const bundles = new BundleService(db);
  const records = () => db.getRepository(slc_bundle_catalog).find({ order: { id: 'ASC' } });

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

  async function pageTrail(req: Request, href: string, title: string) {
    const trail = await readBundleTrail(req.query.bundleTrail, db);
    return trail.at(-1)?.href === href ? trail : [{ href, title }];
  }

  function get(path: string, handler: (req: Request, res: Response) => Promise<unknown>) {
    router.get(path, (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      void handler(req, res).catch(next);
    });
  }

  get('/', async (req, res) => {
    const allRecords = await records();
    const filters = filtersFor(req.query);
    const [demonstration] = catalogResults([demoCatalogEntry], filters);
    const filterOptions = [...allRecords, demoCatalogEntry];
    return res.render('pages/bundlecatalog', {
      title: 'Bundles Catalog',
      items: catalogResults(allRecords, filters),
      total: allRecords.length,
      demonstration,
      filters,
      typeChoices: choices(filterOptions.map(({ type }) => type)),
      platformChoices: choices(filterOptions.map(({ platform_name }) => platform_name)),
      keywordChoices: choices(filterOptions.flatMap(({ keywords }) => keywords ?? [])),
      downloadURL: `${catalogPath}download${queryString(filters)}`,
      keywordURL: (keyword: string) => catalogPath + queryString({ ...filters, keyword }),
    });
  });

  get('/download', async (req, res) => {
    const results = catalogResults(await records(), filtersFor(req.query));
    return res.attachment('bundles-catalog.json').json(results.map(({ id: _id, ...metadata }) => metadata));
  });

  async function item(req: Request, res: Response, fragment: boolean) {
    const id = numericCatalogId(req.params.id);
    if (id === null) return res.status(404).send('Bundle not found.');
    const snapshot = await bundles.getBundleById(id);
    if (!snapshot) return res.status(404).send('Bundle not found.');
    const content = await resolveContent(
      snapshot.contains.flatMap(({ target }) => (target?.catalog === 'SLCItem' ? [target.persistentID] : [])),
    );
    const children = publicContents(snapshot, content);
    if (fragment) return res.render('partials/bundle-contents', { children });
    const { bundle, appearsIn } = snapshot;
    return res.render('pages/bundle-item', {
      title: bundle.title,
      bundleTrail: await pageTrail(req, itemPath(id), bundle.title),
      entry: bundle,
      children,
      parents: appearsIn.map(({ id: parentId, title, type }) => ({ href: itemPath(parentId), title, type })),
      resourceURL: safeCatalogURL(bundle.url),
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
  get('/demo', async (_req, res) => res.redirect(demoPath + demoBook));
  get('/demo/:slug/contents', async (req, res) => {
    const record = getDemoBundle(req.params.slug);
    if (!record) return res.status(404).send('Demonstration entry not found.');
    return res.render('partials/bundle-contents', { children: await demoContents(record) });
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
      ),
      bundleTrail: await pageTrail(req, demoPath + req.params.slug, record.entry.title),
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
