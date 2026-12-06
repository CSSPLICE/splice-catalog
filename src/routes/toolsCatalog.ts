import express from 'express';
import { ToolsCatalogController } from '../controllers/ToolsCatalogController.js';
import { checkRole, roles } from '../middleware/middleware.js';
import { requireCatalogMutation } from '../middleware/catalogMutation.js';

const router = express.Router();
const controller = new ToolsCatalogController();

router.use('/item/:id', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.get('/item/:id/edit', checkRole(roles.admin), (req, res) => controller.editTool(req, res));
router.post('/item/:id/update', checkRole(roles.admin), requireCatalogMutation('Update'), (req, res) =>
  controller.updateTool(req, res),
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
  (req, res) => controller.deleteToolsCatalogItem(req, res),
);

export default router;
