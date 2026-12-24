import express from 'express';
import { ViewController } from '../controllers/ViewController.js';
import { reviewController } from '../controllers/ReviewController.js';
import { checkRole, roles } from '../middleware/middleware.js';
import { requireUploadOrigin } from '../middleware/uploadAccess.js';

const router = express.Router();
const viewController = new ViewController();

router.post('/approve', checkRole(roles.admin), requireUploadOrigin, (req, res, next) => {
  void viewController.approveAll(req, res).catch(next);
});
router.get('/review/:uuid', reviewController.getReview);
router.get('/review/:uuid/sse', reviewController.streamReview);
export default router;
