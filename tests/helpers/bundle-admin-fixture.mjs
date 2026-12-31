import 'reflect-metadata';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import formidable from 'express-formidable';
import { bundlesMysql, bundlesMysqlEnabled, seedBundleTestContent } from './bundles-mysql.mjs';
import { slc_bundle_catalog } from '../../src/db/entities/SLCBundleCatalog.ts';
import { slc_item_catalog } from '../../src/db/entities/SLCItemCatalog.ts';
import { slc_tools_catalog } from '../../src/db/entities/SLCToolsCatalog.ts';
import { OntologyClasses } from '../../src/db/entities/OntologyClass.ts';
import { ValidationJob } from '../../src/db/entities/ValidationJob.ts';
import { ValidationJobConstraint } from '../../src/db/entities/ValidationJobConstraint.ts';
import { ValidationResults } from '../../src/db/entities/ValidationResults.ts';
import { AppDataSource } from '../../src/db/data-source.ts';
import { bundlesMeili, bundlesMeiliEnabled } from './bundles-meili.mjs';
import { BundleSearch } from '../../src/services/BundleSearch.ts';
import { createBundleCatalogRouter } from '../../src/routes/bundleCatalog.ts';
import { BundleService } from '../../src/services/BundleService.ts';
import { ReviewController } from '../../src/controllers/ReviewController.ts';
import { checkRole } from '../../src/middleware/middleware.ts';

export const fixtureID = (name) => `urn:splice:phase5:${name}`;
export const fixtureJob = '563e9eef-9bb6-4b71-b8cb-4b8f2eb82d23';
const adminActor = { subject: 'fixture-admin', roles: ['admin'] };
const ownerSubject = 'fixture-contributor';
const cookieName = 'splice_phase5_role';

export function fixtureMetadata(name, extra = {}) {
  return {
    persistentID: fixtureID(name),
    title: `Fixture ${name}`,
    type: 'section',
    platform_name: 'Fixture platform',
    url: 'https://example.invalid/fixture',
    license: 'https://example.invalid/fixture-license',
    description: 'Synthetic Phase 5 Bundle',
    author: ['Fixture author'],
    institution: ['Fixture institution'],
    keywords: ['Fixture concept'],
    features: ['prose'],
    natural_language: ['en'],
    ...extra,
  };
}

async function seed(db) {
  const bundles = new BundleService(db);
  const repo = db.getRepository(slc_bundle_catalog);
  const existing = (await repo.find({ select: { id: true } })).map(({ id }) => id);
  // The fixture can have more than one page. Reset in the same bounded batches as the UI.
  for (let start = 0; start < existing.length; start += 100) {
    const ids = existing.slice(start, start + 100);
    const preview = await bundles.previewDeletion(adminActor, ids);
    await bundles.deleteSelected(adminActor, ids, preview.revision);
  }
  await db.getRepository(ValidationJob).delete(fixtureJob);
  const platform = db.getRepository(slc_tools_catalog);
  if (!(await platform.existsBy({ platform_name: 'Fixture platform' }))) {
    await platform.insert({
      catalog_type: 'SLCToolsCatalog',
      platform_name: 'Fixture platform',
      url: 'https://example.invalid/platform',
      description: 'Synthetic test platform',
    });
  }
  const ontology = db.getRepository(OntologyClasses);
  if (!(await ontology.existsBy({ class_uri: fixtureID('concept') }))) {
    await ontology.insert({ class_uri: fixtureID('concept'), label: 'Fixture concept' });
  }

  const content = db.getRepository(slc_item_catalog);
  const graphIds = ['activity', 'collision'];
  for (const name of graphIds) {
    if (!(await content.existsBy({ persistentID: fixtureID(name) }))) {
      await seedBundleTestContent(db, {
        catalog_type: 'SLCItem',
        persistentID: fixtureID(name),
        title: `Fixture Content — ${name}`,
        platform_name: 'Fixture platform',
      });
    }
  }
  const write = async (name, metadata) => {
    const { persistentID, ...patch } = fixtureMetadata(name, metadata);
    return (await bundles.upsert(adminActor, persistentID, patch, null)).bundle.id;
  };
  const ids = {};
  ids.shared = await write('shared', {
    title: 'Fixture Section — Shared algorithms',
    features: [],
    contains: [fixtureID('activity'), fixtureID('missing-activity')],
  });
  ids.prose = await write('prose', { title: 'Fixture Section — Prose introduction' });
  ids.collision = await write('collision', { title: 'Fixture Section — Ambiguous identity' });
  ids.graphs = await write('graphs', {
    title: 'Fixture Chapter — Graphs',
    type: 'chapter',
    contains: [fixtureID('shared'), fixtureID('prose'), fixtureID('activity'), fixtureID('collision')],
  });
  ids.search = await write('search', {
    title: 'Fixture Chapter — Search',
    type: 'chapter',
    contains: [fixtureID('shared')],
  });
  ids.book = await write('book', {
    title: 'Fixture Book — Algorithms',
    type: 'book',
    contains: [fixtureID('graphs'), fixtureID('search')],
  });
  for (let n = 1; n <= 8; n++) await write(`appendix-${n}`, { title: `Fixture Section — Appendix ${n}` });
  await db.getRepository(ValidationJob).insert({
    id: fixtureJob,
    submitted_by: ownerSubject,
    catalog_type: 'SLCBundle',
    status: 'complete',
    total: 1,
    processed: 1,
    saved: 1,
    updated: 0,
    rejected: 0,
    warnings: 1,
  });
  await db.getRepository(ValidationJobConstraint).insert({
    job_id: fixtureJob,
    persistentID: fixtureID('shared'),
    catalog_type: 'SLCBundle',
    record_number: 1,
    property: 'contains',
    constraints: { missing: { message: 'Fixture activity is unresolved.', severity: 'light-warning' } },
  });
  return ids;
}

function parseRole(cookie = '') {
  const role = cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${cookieName}=`))
    ?.split('=')[1];
  return ['admin', 'contributor', 'other'].includes(role) ? role : null;
}

export async function openBundleAdminFixture({ port = 0, test, writes = true } = {}) {
  if (!bundlesMysqlEnabled)
    throw new Error('Set BUNDLES_TEST_MYSQL=disposable and use a dedicated local MySQL instance.');
  const cleanups = [];
  const context = { after: (close) => cleanups.push(close), diagnostic: (message) => test?.diagnostic(message) };
  let server;
  let directory;
  const close = async () => {
    if (server) await new Promise((done) => server.close(done));
    for (const cleanup of cleanups) await cleanup();
    if (directory) await rm(directory, { recursive: true, force: true });
  };
  try {
    const { openSchema } = await bundlesMysql(context);
    const db = await openSchema(context);
    await db.runMigrations();
    const ids = await seed(db);
    const meili = bundlesMeiliEnabled ? await bundlesMeili(context) : null;
    const search = meili ? new BundleSearch(db, meili.uid, meili.service) : undefined;
    if (search) await search.rebuild();
    directory = await mkdtemp(join(tmpdir(), 'splice-bundle-admin-'));
    process.env.ADMIN_JS_TMP_DIR = directory;
    process.env.NODE_ENV = 'production';
    const { Router } = await import('adminjs');
    const { buildAssets, buildRoutes } = await import('@adminjs/express');
    const { componentsBundler, generateUserComponentEntry } = await import('adminjs/bundler');
    const { createAdmin } = await import('../../src/admin-panel/adminjs-setup.ts');
    const { bundleAdminRoutes, guardNativeBundleWrites } = await import('../../src/admin-panel/bundle-admin-routes.ts');
    const admin = createAdmin(db, writes);
    const entry = join(directory, 'entry.js');
    await writeFile(entry, generateUserComponentEntry(admin, directory));
    componentsBundler.setInputOption('input', entry).setOutputOption('file', join(directory, 'bundle.js'));
    await componentsBundler.build();

    const app = express();
    const router = express.Router();
    const review = new ReviewController(db);
    let origin;
    app.set('view engine', 'ejs');
    app.set('views', resolve('src/views'));
    app.use(express.json({ limit: '2mb' }));
    app.use(express.urlencoded({ extended: false }));
    app.use(express.static(resolve('src/public')));
    app.use((req, res, next) => {
      if (req.get('host') !== new URL(origin).host) return res.sendStatus(403);
      const role = parseRole(req.headers.cookie);
      const roles = role === 'admin' ? ['admin'] : role ? ['contributor'] : [];
      const user = role ? { sub: `fixture-${role}`, 'https://roles': roles } : null;
      req.oidc = { isAuthenticated: () => !!role, user };
      Object.assign(res.locals, { bundlesCatalogEnabled: Boolean(search), user, isAdmin: role === 'admin', showLoginButton: false });
      next();
    });
    app.get('/fixture', (_req, res) =>
      res.type('html').send(`<!doctype html><meta name="viewport" content="width=device-width">
      <title>SPLICE Phase 5 fixture</title><h1>SPLICE Phase 5 fixture</h1>
      <form method="post" action="/fixture/login"><button name="role" value="admin">Sign in as fixture administrator</button>
      <button name="role" value="contributor">Sign in as fixture uploader</button>
      <button name="role" value="other">Sign in as another contributor</button></form>
      <form method="post" action="/fixture/reset"><button>Reset synthetic fixtures</button></form>`),
    );
    app.post('/fixture/login', (req, res) => {
      if (req.get('origin') !== origin || !['admin', 'contributor', 'other'].includes(req.body.role))
        return res.sendStatus(403);
      res.cookie(cookieName, req.body.role, { sameSite: 'strict', httpOnly: true });
      return res.redirect(303, req.body.role === 'admin' ? '/admin' : `/review/${fixtureJob}`);
    });
    app.post('/fixture/reset', checkRole('admin'), (req, res, next) => {
      if (req.get('origin') !== origin) return res.sendStatus(403);
      return seed(db)
        .then(async (fresh) => {
          if (search) await search.rebuild();
          Object.assign(ids, fresh);
          return req.is('application/json')
            ? res.json(fresh)
            : res.redirect(303, '/admin/resources/slc_bundle_catalog');
        })
        .catch(next);
    });
    app.get('/review/:uuid', review.getReview);
    app.get('/review/:uuid/sse', review.streamReview);
    // Invoke the real legacy download handler against only this disposable schema.
    const { downloadValidationResults } = await import('../../src/controllers/ViewController.ts');
    const getRepository = AppDataSource.getRepository.bind(AppDataSource);
    AppDataSource.getRepository = (entity) =>
      entity === ValidationResults ? db.getRepository(entity) : getRepository(entity);
    cleanups.unshift(async () => {
      AppDataSource.getRepository = getRepository;
    });
    app.get('/download-validation-results', checkRole('admin'), downloadValidationResults);
    if (search) app.use('/bundlecatalog', createBundleCatalogRouter(db, search, false, writes));
    app.use('/admin/bundles', bundleAdminRoutes(db, writes, new BundleService(db, undefined, search)));
    app.use('/admin', checkRole('admin'));
    guardNativeBundleWrites(router);
    router.post('/api/resources/:resourceId/*', (_req, res) => {
      res.status(403).json({ message: 'Only Bundle workflows are write-enabled in this fixture.' });
    });
    router.use(formidable());
    buildAssets({ admin, router, assets: Router.assets, routes: Router.routes });
    buildRoutes({ admin, router, routes: Router.routes });
    app.use('/admin', router);
    server = app.listen(port, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${server.address().port}`;
    process.env.baseURL = origin;
    return { origin, db, ids, search, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const fixture = await openBundleAdminFixture({ port: Number(process.env.BUNDLE_ADMIN_FIXTURE_PORT || 4178) });
  console.log(`Phase 5 fixture login: ${fixture.origin}/fixture`);
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => void fixture.close().then(() => process.exit(0)));
  }
}
