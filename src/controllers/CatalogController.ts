import { meilisearchService } from '../services/MeilisearchService.js';
import { validate } from 'class-validator';
import { Request, Response } from 'express';
import { AppDataSource } from '../db/data-source.js';
import { ResponseUtil } from '../utils/Response.js';
import { CreateSLCItemDTO } from '../dtos/SLCItemDTO.js';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';

const normalizeSearchQuery = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ');
};

export class CatalogController {
  async searchCatalog(req: Request, res: Response): Promise<Response> {
    try {
      const query = normalizeSearchQuery(req.query.q);
      const searchResults = await meilisearchService.search(query);
      return ResponseUtil.sendResponse(res, searchResults, 200);
    } catch (error) {
      console.error('Search Error:', error);
      return ResponseUtil.sendError(res, 'Search operation failed', 500, error);
    }
  }

  async getCatalog(req: Request, res: Response): Promise<Response> {
    const catalog_data = await AppDataSource.getRepository(slc_item_catalog).find();
    return ResponseUtil.sendResponse(res, catalog_data, 200);
  }

  async createCatalogItem(req: Request, res: Response): Promise<Response> {
    const CatalogData = req.body;
    switch (CatalogData.catalog_type) {
      case 'SLCItemCatalog': {
        const dto = new CreateSLCItemDTO();
        Object.assign(dto, CatalogData);
        const err = await validate(dto);
        if (err.length !== 0) {
          return ResponseUtil.sendError(res, 'Invalid data', 400, err);
        }
        break;
      }
      case 'DatasetCatalog': {
        break;
      }
      default: {
        break;
      }
    }
    const repo = AppDataSource.getRepository(CatalogData.catalog_type);
    const CatalogItem = repo.create(CatalogData);
    await repo.save(CatalogItem);
    if (CatalogData.catalog_type === 'SLCItemCatalog') {
      try {
        await meilisearchService.indexCatalogItems([CatalogItem]);
        console.log('Successfully synced new item to Meilisearch');
      } catch (err) {
        console.error('Search Indexing Error:', err);
      }
    }

    return ResponseUtil.sendResponse(res, CatalogItem, 201);
  }

  async deleteCatalogItem(req: Request, res: Response): Promise<Response> {
    const { id } = req.params;
    const numericId = Number(id);
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(numericId) || numericId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid catalog item ID.' });
    }

    let title: string;
    try {
      // Resolve the public numeric ID to the full entity. remove() uses its
      // persistentID primary key and preserves the existing AfterRemove hook.
      const repo = AppDataSource.getRepository(slc_item_catalog);
      const item = await repo.findOneBy({ id: numericId });
      if (!item) {
        return res.status(404).json({ success: false, message: 'This catalog item no longer exists.' });
      }
      title = item.title;
      await repo.remove(item);
    } catch (error) {
      console.error('Catalog Deletion Error:', error);
      return res
        .status(500)
        .json({ success: false, message: 'Unable to delete this catalog item. Refresh the catalog before retrying.' });
    }

    try {
      // The entity hook is best-effort. Retain the existing explicit cleanup,
      // and confirm completion before reporting that both stores are updated.
      await meilisearchService.deleteDocument(numericId, true);
    } catch (error) {
      console.error('Search Deletion Error:', error);
      return res.status(502).json({
        success: false,
        deleted: true,
        id: numericId,
        message:
          'The item was deleted from the database, but search-index cleanup could not be confirmed. Contact an administrator before retrying.',
      });
    }

    return res.json({ success: true, deleted: true, id: numericId, message: `Deleted “${title}”.` });
  }

  async getCatalogItemByID(req: Request, res: Response): Promise<Response | void> {
    const { id } = req.params;
    const idNumber = Number(id);

    if (isNaN(idNumber)) {
      return res.status(400).send('Invalid catalog ID');
    }

    try {
      const item = await AppDataSource.getRepository(slc_item_catalog).findOneBy({
        id: idNumber,
      });

      if (!item) {
        return res.status(404).render('pages/item', {
          item: null,
          title: 'Item Not Found',
        });
      }

      return res.render('pages/item', {
        item,
        title: 'Item View',
      });
    } catch (error) {
      console.error('Error retrieving item:', error);
      return res.status(500).send('Internal Server Error');
    }
  }
}
