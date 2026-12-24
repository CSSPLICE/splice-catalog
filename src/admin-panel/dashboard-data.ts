import type { Request, Response } from 'express';
import { hasRole, roles } from '../middleware/middleware.js';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';
import { slc_tools_catalog } from '../db/entities/SLCToolsCatalog.js';
import { dataset_catalog } from '../db/entities/DatasetCatalog.js';
import { slc_bundle_catalog } from '../db/entities/SLCBundleCatalog.js';

/** Only aggregate counts cross this boundary; a failed catalog never masks another. */
export async function dashboardHandler(request: Request, response: Response, bundleWrites = false) {
  response.set('Cache-Control', 'no-store');
  // Keep the data boundary protected even if this handler is mounted independently.
  if (!hasRole(request, roles.admin)) {
    response.status(request.oidc?.isAuthenticated() ? 403 : 401).json({ error: 'Administrator access required' });
    return null;
  }

  const models = {
    content: () => slc_item_catalog.count(),
    tools: () => slc_tools_catalog.count(),
    dataset: () => dataset_catalog.count(),
    bundles: () => slc_bundle_catalog.count(),
  };
  const counts = await Promise.all(
    Object.entries(models).map(async ([name, countRecords]) => {
      try {
        const count = await countRecords();
        return [name, Number.isSafeInteger(count) && count >= 0 ? count : null];
      } catch {
        return [name, null];
      }
    }),
  );
  return { counts: Object.fromEntries(counts), ...(bundleWrites ? { bundleWrites } : {}) };
}
