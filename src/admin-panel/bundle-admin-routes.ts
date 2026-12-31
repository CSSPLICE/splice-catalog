import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { DataSource } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import { requireCatalogMutation } from '../middleware/catalogMutation.js';
import { checkRole, roles } from '../middleware/middleware.js';
import { uploadActor } from '../middleware/uploadAccess.js';
import {
  bundleSnapshotFindings,
  loadBundleVocabulary,
  parseBundleMetadata,
  type MetadataFinding,
} from '../services/BundleMetadata.js';
import { BundleService, type BundleActor, type BundlePatch } from '../services/BundleService.js';
import { CatalogScopeError } from '../utils/catalogSearch.js';
import logger from '../utils/logger.js';

const lifetimeMs = 2 * 60_000;
type Confirmation = { ids: number[]; subject: string; revision: string; expiresAt: number };
type Snapshot = NonNullable<Awaited<ReturnType<BundleService['getBundle']>>>;

export function bundleAdminWritesEnabled(env = process.env) {
  return env.NODE_ENV === 'development' && env.BUNDLE_ADMIN_WRITES === 'true';
}

export function guardNativeBundleWrites(router: Router) {
  router.post('/api/resources/slc_bundle_catalog/*', (_req, res) => {
    res.status(403).json({ message: 'Use the protected Bundle workflow.' });
  });
}

function numericId(value: unknown) {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^[1-9]\d*$/.test(String(value))) {
    throw new CatalogScopeError('Supply a valid Bundle record ID.');
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id)) throw new CatalogScopeError('Supply a valid Bundle record ID.');
  return id;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new CatalogScopeError('Supply a JSON object.');
  }
  return value as Record<string, unknown>;
}

function revision(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new CatalogScopeError('A current membership revision is required.', 409);
  }
  return value;
}

export function bundleAdminRoutes(
  db: DataSource = AppDataSource,
  enableFixtureWrites = false,
  bundles = new BundleService(db),
) {
  if (
    enableFixtureWrites &&
    (db === AppDataSource ||
      db.options.type !== 'mysql' ||
      db.options.host !== '127.0.0.1' ||
      !/^splice_bundles_[a-f0-9]{16}$/.test(String(db.options.database)))
  ) {
    throw new Error('Bundle admin mutations require an isolated fixture database.');
  }
  const router = Router();
  const confirmations = new Map<string, Confirmation>();

  router.use(checkRole(roles.admin), (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  function endpoint(work: (req: Request, res: Response, actor: BundleActor) => Promise<unknown>) {
    return async (req: Request, res: Response) => {
      const actor = uploadActor(req);
      if (!actor || !actor.roles.includes(roles.admin))
        return res.status(403).json({ message: 'Administrator access required.' });
      try {
        await work(req, res, actor);
      } catch (error) {
        if (error instanceof CatalogScopeError) return res.status(error.status).json({ message: error.message });
        logger.error('Bundle administration request failed', {
          errorType: error instanceof Error ? error.name : 'unknown',
        });
        return res.status(500).json({ message: 'The Bundle request could not be completed.' });
      }
    };
  }

  const enabled: import('express').RequestHandler = (_req, res, next) => {
    if (enableFixtureWrites || (db === AppDataSource && bundleAdminWritesEnabled())) return next();
    res.status(403).json({ message: 'Live Bundle writes are disabled.' });
  };

  async function current(id: unknown) {
    const snapshot = await bundles.getBundleById(numericId(id));
    if (!snapshot) throw new CatalogScopeError('Bundle not found.', 404);
    return snapshot;
  }

  router.get(
    '/:id',
    endpoint(async (req, res) => {
      const snapshot = await current(req.params.id);
      const { id: _id, ...metadata } = snapshot.bundle;
      let findings: MetadataFinding[] | null = null;
      try {
        const parsed = parseBundleMetadata(metadata, await loadBundleVocabulary(db));
        findings = bundleSnapshotFindings(parsed.findings, snapshot);
      } catch (error) {
        logger.error('Unable to validate current Bundle metadata', { errorType: error instanceof Error ? error.name : 'unknown' });
      }
      return res.json({ ...snapshot, findings });
    }),
  );
  router.get(
    '/:id/lookup',
    endpoint(async (req, res) => {
      if (typeof req.query.persistentID !== 'string')
        throw new CatalogScopeError('An exact persistent ID is required.');
      return res.json(await bundles.inspectMembership(numericId(req.params.id), req.query.persistentID));
    }),
  );

  function save(edit: boolean) {
    return endpoint(async (req, res, actor) => {
      const body = object(req.body);
      const submitted = object(body.metadata);
      const before = edit ? await current(req.params.id) : null;
      const metadata = { ...submitted };
      if (before) {
        if (Object.hasOwn(metadata, 'persistentID') || Object.hasOwn(metadata, 'catalog_type')) {
          throw new CatalogScopeError('Bundle identity cannot be edited.');
        }
        const { id: _id, ...stored } = before.bundle;
        Object.assign(metadata, { ...stored, ...submitted });
      } else if (!Object.hasOwn(metadata, 'catalog_type')) {
        metadata.catalog_type = 'SLCBundle';
      }
      const parsed = parseBundleMetadata(metadata, await loadBundleVocabulary(db));
      if (!parsed.persistentID || parsed.findings.some(({ severity }) => severity === 'error')) {
        return res.status(422).json({ message: 'Check the Bundle metadata.', findings: parsed.findings });
      }
      const patch = before
        ? (Object.fromEntries(
            Object.entries(parsed.patch).filter(([key]) => Object.hasOwn(submitted, key)),
          ) as BundlePatch)
        : parsed.patch;
      const result = await bundles.upsert(actor, parsed.persistentID, patch, before ? revision(body.revision) : null);
      return res.status(edit ? 200 : 201).json({
        id: result.bundle.id,
        findings: bundleSnapshotFindings(parsed.findings, result),
      });
    });
  }
  router.post('/', requireCatalogMutation('Creation'), enabled, save(false));
  router.post('/:id/edit', requireCatalogMutation('Update'), enabled, save(true));
  router.post(
    '/:id/memberships',
    requireCatalogMutation('Update'),
    enabled,
    endpoint(async (req, res, actor) => {
      const { bundle } = await current(req.params.id);
      const body = object(req.body);
      const expected = revision(body.revision);
      let result;
      switch (body.operation) {
        case 'add':
          if (typeof body.persistentID !== 'string') throw new CatalogScopeError('A persistent ID is required.');
          result = await bundles.addMembership(actor, bundle.persistentID, expected, body.persistentID);
          break;
        case 'remove':
          if (!Number.isInteger(body.position)) throw new CatalogScopeError('A position is required.');
          result = await bundles.removeMembership(actor, bundle.persistentID, expected, body.position as number);
          break;
        case 'reorder':
          if (!Array.isArray(body.positions) || !body.positions.every(Number.isInteger)) {
            throw new CatalogScopeError('Supply all current membership positions.');
          }
          result = await bundles.reorderMemberships(actor, bundle.persistentID, expected, body.positions);
          break;
        default:
          throw new CatalogScopeError('Unrecognized membership operation.');
      }
      return res.json({ ...result, findings: bundleSnapshotFindings([], result) });
    }),
  );

  router.post(
    '/deletion/preview',
    requireCatalogMutation('Deletion'),
    enabled,
    endpoint(async (req, res, actor) => {
      const { ids } = object(req.body);
      if (!Array.isArray(ids) || ids.length > 100) throw new CatalogScopeError('Select up to 100 Bundles.');
      const selection = ids.map(numericId);
      const now = Date.now();
      for (const [token, plan] of confirmations) if (plan.expiresAt <= now) confirmations.delete(token);
      if (confirmations.size >= 1000)
        throw new CatalogScopeError('Too many pending confirmations. Try again shortly.', 429);
      const { revision: version, ...preview } = await bundles.previewDeletion(actor, selection);
      const confirmationToken = randomBytes(32).toString('base64url');
      confirmations.set(confirmationToken, {
        ids: selection,
        subject: actor.subject,
        revision: version,
        expiresAt: Date.now() + lifetimeMs,
      });
      return res.json({ ...preview, confirmationToken });
    }),
  );
  router.post(
    '/deletion/execute',
    requireCatalogMutation('Deletion'),
    enabled,
    endpoint(async (req, res, actor) => {
      const { confirmationToken: token } = object(req.body);
      const plan = typeof token === 'string' && confirmations.get(token);
      if (!plan || plan.expiresAt <= Date.now() || plan.subject !== actor.subject) {
        throw new CatalogScopeError('Confirmation expired or is unavailable. Create a new preview.', 409);
      }
      confirmations.delete(token as string);
      return res.json({ deleted: await bundles.deleteSelected(actor, plan.ids, plan.revision, plan.expiresAt) });
    }),
  );

  return router;
}
