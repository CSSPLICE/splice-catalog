import express from 'express';
import { SearchController } from '../controllers/SearchController.js';

const searchController = new SearchController();
const router = express.Router();

router.get('/results', (req, res) => searchController.searchCatalogResults(req, res));
router.post('/', (req, res) => searchController.searchCatalog(req, res));
router.get('/', (req, res) => searchController.searchCatalog(req, res)); //for pagination links
router.get('/export', (req, res) => searchController.exportSearchResults(req, res));
export default router;
