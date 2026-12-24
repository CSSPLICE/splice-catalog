import express from 'express';
import { downloadValidationResults, ViewController } from '../controllers/ViewController.js';
import multer from 'multer';
import { tmpdir } from 'node:os';
import pkg from 'express-openid-connect';
import { checkRole, roles } from '../middleware/middleware.js';
import { requireUploadAccess, requireUploadOrigin } from '../middleware/uploadAccess.js';
const { requiresAuth } = pkg;

const viewController = new ViewController();

const router = express.Router();

const maxSize = 1000000 * 50;

const upload = multer({ dest: tmpdir(), limits: { fileSize: maxSize, files: 1 } });

router.get('/', viewController.homeView);
router.post('/upload', requireUploadAccess, requireUploadOrigin, upload.single('file'), viewController.uploadPost);
router.get('/upload', requireUploadAccess, viewController.uploadView);

router.get('/instructions', viewController.instructionsView);
router.get('/toolcatalog/item/:id', (req, res) => viewController.toolItemView(req, res));
router.get('/datasetcatalog/item/:id', (req, res) => viewController.datasetItemView(req, res));
router.get('/catalog', viewController.catalogView);
router.get('/datasetcatalog', viewController.datasetCatalogView);
router.get('/toolcatalog', viewController.toolView);
router.get('/about', viewController.aboutView);
router.get('/profile', requiresAuth(), viewController.profileView);
router.get('/download-validation-results', checkRole(roles.admin), downloadValidationResults);

export default router;
