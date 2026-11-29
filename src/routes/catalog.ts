import express, { Request, Response, NextFunction } from 'express';
import { CatalogController } from '../controllers/CatalogController.js';
import { SearchController } from '../controllers/SearchController.js';
import { checkRole, roles } from '../middleware/middleware.js';

const router = express.Router();

const catalogController = new CatalogController();
const searchController = new SearchController();

router.get('/super-search', (req, res) => searchController.searchCatalog(req, res));

router.post('/', catalogController.createCatalogItem);
// No shared CSRF helper exists. Require an AJAX JSON request from the configured
// application origin; never trust Host/forwarded headers to establish that origin.
function requireDeleteRequest(req: Request, res: Response, next: NextFunction) {
  res.set('Cache-Control', 'no-store');
  const rolesClaim = req.oidc?.user?.['https://roles'];
  if (!Array.isArray(rolesClaim) || !rolesClaim.includes(roles.admin)) {
    return res.status(403).json({ success: false, message: 'Administrator role required.' });
  }
  let applicationOrigin: string;
  try {
    const applicationUrl = new URL(process.env.baseURL || '');
    if (!['http:', 'https:'].includes(applicationUrl.protocol)) throw new Error('Invalid application origin');
    applicationOrigin = applicationUrl.origin;
  } catch {
    return res
      .status(503)
      .json({ success: false, message: 'Catalog deletion is unavailable: application origin is not configured.' });
  }
  if (
    req.get('origin') !== applicationOrigin ||
    req.get('sec-fetch-site') === 'cross-site' ||
    req.get('x-splice-csrf') !== '1' ||
    !req.is('application/json')
  ) {
    return res.status(403).json({
      success: false,
      message: 'Deletion requires a same-origin catalog request. Reload the page and try again.',
    });
  }
  next();
}

router.post('/:id', checkRole(roles.admin), requireDeleteRequest, (req, res) =>
  catalogController.deleteCatalogItem(req, res),
);
router.get('/item/:id', (req, res) => catalogController.getCatalogItemByID(req, res));
router.get('/search/export', (req, res) => searchController.exportSearchResults(req, res));

export default router;
