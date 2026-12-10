import express from 'express';
import { DatasetCatalogController } from '../controllers/DatasetCatalogController.js';
import { checkRole, roles } from '../middleware/middleware.js';
import { requireCatalogMutation } from '../middleware/catalogMutation.js';

const router = express.Router();
const controller = new DatasetCatalogController();

router.use('/item/:id', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.get('/item/:id/edit', checkRole(roles.admin), (req, res) => controller.editDataset(req, res));
router.post('/item/:id/update', checkRole(roles.admin), requireCatalogMutation('Update'), (req, res) =>
  controller.updateDataset(req, res),
);

// Register fixed bulk routes before individual record routes; apply no-store even to rejected requests.
router.use('/bulk-delete', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.post('/bulk-delete/preview', checkRole(roles.admin), requireCatalogMutation('Deletion'), (req, res) =>
  controller.previewBulkDeletion(req, res),
);
router.post('/bulk-delete/execute', checkRole(roles.admin), requireCatalogMutation('Deletion'), (req, res) =>
  controller.executeBulkDeletion(req, res),
);

router.post(
  '/:id',
  (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  },
  checkRole(roles.admin),
  requireCatalogMutation('Deletion'),
  (req, res) => controller.deleteDatasetCatalogItem(req, res),
);

export default router;
