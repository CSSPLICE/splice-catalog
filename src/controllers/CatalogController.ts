import { meilisearchService } from '../services/MeilisearchService.js';
import { validate } from 'class-validator';
import { Request, Response } from 'express';
import { AppDataSource } from '../db/data-source.js';
import { ResponseUtil } from '../utils/Response.js';
import { CreateSLCItemDTO } from '../dtos/SLCItemDTO.js';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';
import { parseSLCItemEditPayload, validateSLCItemEdit, SLC_ITEM_EDIT_FIELDS } from '../dtos/SLCItemEditDTO.js';
import { catalogReturnPath } from '../utils/catalogNavigation.js';
import { catalogRenderHelpers } from '../utils/catalogRendering.js';

const normalizeSearchQuery = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ');
};

const catalogItemId = (id: string): number | null => {
  const value = Number(id);
  return /^\d+$/.test(id) && Number.isSafeInteger(value) && value > 0 ? value : null;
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
    const numericId = catalogItemId(id);
    if (numericId === null) {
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

  async editCatalogItem(req: Request, res: Response): Promise<Response | void> {
    res.set('Cache-Control', 'no-store');
    const id = catalogItemId(req.params.id);
    if (id === null) return res.status(400).send('Invalid catalog item ID.');
    try {
      const item = await AppDataSource.getRepository(slc_item_catalog).findOneBy({ id });
      if (!item) return res.status(404).send('This catalog item no longer exists.');
      const returnTo = catalogReturnPath(req.query.returnTo);
      const returnURL = new URL(returnTo, 'https://catalog.invalid');
      // Do not serialize the entity or include identifiers, relations, or history.
      const metadata = Object.fromEntries(SLC_ITEM_EDIT_FIELDS.map((field) => [field, item[field]]));
      return res.render('pages/item-edit', {
        title: 'Edit Catalog Item',
        metadata,
        updateURL: `/catalog/item/${id}/update`,
        returnTo,
        catalogURL: /^\/(?:catalog|search)\/?$/.test(returnURL.pathname) ? returnTo : '/catalog',
      });
    } catch (error) {
      console.error('Catalog Editor Error:', error);
      return res.status(500).send('Unable to load the catalog editor. Please try again.');
    }
  }

  /** POST {} retries search synchronization using MySQL, without replaying stale form data. */
  async updateCatalogItem(req: Request, res: Response): Promise<Response> {
    const numericId = catalogItemId(req.params.id);
    if (numericId === null) {
      return res.status(400).json({ success: false, message: 'Invalid catalog item ID.' });
    }
    const parsed = parseSLCItemEditPayload(req.body);
    if ('error' in parsed) {
      return res.status(400).json({ success: false, message: parsed.error, errors: { _form: [parsed.error] } });
    }

    let changed: boolean;
    try {
      const result = await AppDataSource.transaction(async (manager) => {
        // The lock lasts through save/commit. A delete either finishes before this
        // lookup (404) or waits until commit; save() cannot resurrect a missing row.
        const repo = manager.getRepository(slc_item_catalog);
        const item = await repo.findOne({ where: { id: numericId }, lock: { mode: 'pessimistic_write' } });
        if (!item) return { kind: 'missing' } as const;
        const { changes, errors } = validateSLCItemEdit(parsed.payload, item);
        if (Object.keys(errors).length) return { kind: 'invalid', errors } as const;
        const hasChanges = Object.keys(changes).length > 0;
        if (hasChanges) {
          // changes contains only normalized, explicitly allowlisted metadata.
          // Keep identifiers/relations, and index only after this transaction commits.
          Object.assign(item, changes);
          await repo.save(item, { listeners: false });
        }
        return { kind: 'saved', changed: hasChanges } as const;
      });
      if (result.kind === 'missing') {
        return res.status(404).json({ success: false, message: 'This catalog item no longer exists.' });
      }
      if (result.kind === 'invalid') {
        return res
          .status(422)
          .json({ success: false, message: 'Check the highlighted metadata fields.', errors: result.errors });
      }
      changed = result.changed;
    } catch (error) {
      console.error('Catalog Update Error:', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to confirm this catalog update. Refresh the record before retrying.',
      });
    }

    try {
      const state = await this.synchronizeCatalogItem(numericId);
      if (state === 'deleted') {
        return res.status(409).json({
          success: false,
          saved: true,
          deleted: true,
          id: numericId,
          searchSynced: true,
          message: 'The catalog item was deleted by another request after this update. It has not been recreated.',
        });
      }
    } catch (error) {
      console.error('Catalog Update Search Error:', error);
      return res.status(502).json({
        success: false,
        saved: true,
        id: numericId,
        searchSynced: false,
        retryable: true,
        message:
          'The database changes were saved, but search synchronization could not be confirmed. Retry synchronization without resubmitting metadata.',
      });
    }

    return res.json({
      success: true,
      saved: true,
      id: numericId,
      searchSynced: true,
      message: changed
        ? 'Changes saved and search synchronized.'
        : 'Search synchronized with the current catalog record.',
    });
  }

  private async synchronizeCatalogItem(id: number): Promise<'synchronized' | 'deleted'> {
    const repo = AppDataSource.getRepository(slc_item_catalog);
    let item = await repo.findOneBy({ id });
    // A bounded recheck handles an edit/delete that completes while indexing.
    // This is not an atomic transaction across MySQL and Meilisearch; other
    // writers or a process crash can still require a later explicit retry.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!item) {
        await meilisearchService.deleteDocument(id, true);
        return 'deleted';
      }
      await meilisearchService.indexCatalogItems([item], true);
      const latest = await repo.findOneBy({ id });
      if (!latest) {
        await meilisearchService.deleteDocument(id, true);
        return 'deleted';
      }
      if (JSON.stringify(latest) === JSON.stringify(item)) return 'synchronized';
      item = latest;
    }
    throw new Error('Catalog item kept changing during search synchronization');
  }

  async getCatalogItemByID(req: Request, res: Response): Promise<Response | void> {
    const { id } = req.params;
    const idNumber = catalogItemId(id);

    if (idNumber === null) {
      return res.status(400).send('Invalid catalog ID');
    }

    try {
      const item = await AppDataSource.getRepository(slc_item_catalog).findOneBy({
        id: idNumber,
      });

      if (!item) {
        return res.status(404).send('This catalog item no longer exists.');
      }

      return res.render('pages/item', {
        ...catalogRenderHelpers,
        returnTo: catalogReturnPath(req.originalUrl || `/catalog/item/${idNumber}`),
        item,
        title: 'Item View',
      });
    } catch (error) {
      console.error('Error retrieving item:', error);
      return res.status(500).send('Internal Server Error');
    }
  }
}
