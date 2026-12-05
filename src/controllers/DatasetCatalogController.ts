import { Request, Response } from 'express';
import { QueryFailedError } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import { dataset_catalog } from '../db/entities/DatasetCatalog.js';
import { CatalogScopeError, numericCatalogId } from '../utils/catalogSearch.js';
import { catalogDeletionConfirmations } from '../services/CatalogDeletionConfirmationService.js';

export class DatasetCatalogController {
  async previewBulkDeletion(req: Request, res: Response): Promise<Response> {
    try {
      return res.json(await catalogDeletionConfirmations.preview('datasets', req.oidc?.user?.sub, req.body));
    } catch (error) {
      return res.status(error instanceof CatalogScopeError ? error.status : 500).json({
        success: false,
        message:
          error instanceof CatalogScopeError
            ? error.message
            : 'Deletion preview could not be verified. No records were deleted.',
      });
    }
  }

  async executeBulkDeletion(req: Request, res: Response): Promise<Response> {
    try {
      return res.json(await catalogDeletionConfirmations.execute('datasets', req.oidc?.user?.sub, req.body));
    } catch (error) {
      return res.status(error instanceof CatalogScopeError ? error.status : 500).json({
        success: false,
        message:
          error instanceof CatalogScopeError
            ? error.message
            : 'Bulk deletion could not be confirmed. Refresh the catalog before retrying. The request will not be retried automatically.',
      });
    }
  }

  async deleteDatasetCatalogItem(req: Request, res: Response): Promise<Response> {
    const id = numericCatalogId(req.params.id);
    if (id === null) return res.status(400).json({ success: false, message: 'Invalid dataset ID.' });

    try {
      const result = await AppDataSource.transaction(async (manager) => {
        // Serialize with other row writers; success is returned only after the transaction commits.
        const repo = manager.getRepository(dataset_catalog);
        const dataset = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!dataset) return null;
        const title = dataset.title?.trim() || dataset.dataset_name?.trim() || 'Dataset';
        await repo.remove(dataset);
        return { title };
      });
      if (!result) return res.status(404).json({ success: false, message: 'This dataset no longer exists.' });
      return res.json({ success: true, deleted: true, id, message: `Deleted dataset “${result.title}”.` });
    } catch (error) {
      if (
        error instanceof QueryFailedError &&
        ['ER_ROW_IS_REFERENCED', 'ER_ROW_IS_REFERENCED_2'].includes(error.driverError.code)
      ) {
        return res.status(409).json({ success: false, message: 'Related records prevent deletion of this dataset.' });
      }
      console.error('Dataset Catalog Deletion Error:', error);
      return res.status(500).json({
        success: false,
        message: 'Dataset deletion could not be confirmed. Refresh the catalog before retrying.',
      });
    }
  }
}
