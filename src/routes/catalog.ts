import express from 'express';
import { CatalogController } from '../controllers/CatalogController.js';
import { SearchController } from '../controllers/SearchController.js';
import { checkRole, roles } from '../middleware/middleware.js';
import { requireCatalogMutation } from '../middleware/catalogMutation.js';

const router = express.Router();

const catalogController = new CatalogController();
const searchController = new SearchController();

router.get('/super-search', (req, res) => searchController.searchCatalog(req, res));

router.post('/', checkRole(roles.admin), requireCatalogMutation('Creation'), catalogController.createCatalogItem);

router.get(
  '/item/:id/edit',
  (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  },
  checkRole(roles.admin),
  (req, res) => catalogController.editCatalogItem(req, res),
);
router.post('/item/:id/update', checkRole(roles.admin), requireCatalogMutation('Update'), (req, res) =>
  catalogController.updateCatalogItem(req, res),
);
router.use('/bulk-delete', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.post('/bulk-delete/preview', checkRole(roles.admin), requireCatalogMutation('Deletion'), (req, res) =>
  catalogController.previewBulkDeletion(req, res),
);
router.post('/bulk-delete/execute', checkRole(roles.admin), requireCatalogMutation('Deletion'), (req, res) =>
  catalogController.executeBulkDeletion(req, res),
);
router.post('/:id', checkRole(roles.admin), requireCatalogMutation('Deletion'), (req, res) =>
  catalogController.deleteCatalogItem(req, res),
);
router.get('/item/:id', (req, res) => catalogController.getCatalogItemByID(req, res));
router.get('/search/export', (req, res) => searchController.exportSearchResults(req, res));

export default router;
