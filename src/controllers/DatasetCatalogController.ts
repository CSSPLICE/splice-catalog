import { Request, Response } from 'express';
import { QueryFailedError } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import { dataset_catalog } from '../db/entities/DatasetCatalog.js';
import { CatalogScopeError, numericCatalogId } from '../utils/catalogSearch.js';
import { catalogDeletionConfirmations } from '../services/CatalogDeletionConfirmationService.js';

import { datasetEditFields, parseDatasetEditPayload, validateDatasetEdit } from '../dtos/DatasetCatalogEditDTO.js';
import { catalogReturnPath } from '../utils/catalogNavigation.js';

export class DatasetCatalogController {
  async editDataset(req: Request, res: Response): Promise<Response | void> {
    res.set('Cache-Control', 'no-store');
    const id = numericCatalogId(req.params.id);
    if (id === null) return res.status(400).send('Invalid dataset ID.');
    try {
      const dataset = await AppDataSource.getRepository(dataset_catalog).findOneBy({ id });
      if (!dataset) return res.status(404).send('This dataset no longer exists.');
      const returnTo = catalogReturnPath(req.query.returnTo, 'datasets');
      return res.render('pages/item-edit', {
        title: 'Edit Dataset',
        editorCatalog: 'datasets',
        datasetFields: datasetEditFields(dataset),
        updateURL: `/datasetcatalog/item/${id}/update`,
        returnTo,
        catalogURL: /^\/datasetcatalog\/?$/.test(new URL(returnTo, 'https://catalog.invalid').pathname)
          ? returnTo
          : '/datasetcatalog',
      });
    } catch {
      return res.status(500).send('Unable to load the dataset editor. Please try again.');
    }
  }

  async updateDataset(req: Request, res: Response): Promise<Response> {
    const id = numericCatalogId(req.params.id);
    if (id === null) return res.status(400).json({ success: false, message: 'Invalid dataset ID.' });
    const parsed = parseDatasetEditPayload(req.body);
    if ('error' in parsed)
      return res.status(400).json({ success: false, message: parsed.error, errors: { _form: [parsed.error] } });
    try {
      const result = await AppDataSource.transaction(async (manager) => {
        const repo = manager.getRepository(dataset_catalog);
        // Same row-lock ordering as the existing SLC editor. Deletes either
        // precede this read (404) or wait for commit. Never save/insert entities.
        const dataset = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!dataset) return { kind: 'missing' } as const;
        const { changes, errors } = validateDatasetEdit(parsed.payload, dataset);
        if (Object.keys(errors).length) return { kind: 'invalid', errors } as const;
        const changed = Object.keys(changes).length > 0;
        if (changed && (await repo.update({ id }, changes as unknown as Partial<dataset_catalog>)).affected !== 1)
          return { kind: 'missing' } as const;
        return { kind: 'saved', changed } as const;
      });
      if (result.kind === 'missing')
        return res.status(404).json({ success: false, message: 'This dataset no longer exists.' });
      if (result.kind === 'invalid')
        return res
          .status(422)
          .json({ success: false, message: 'Check the highlighted metadata fields.', errors: result.errors });
      return res.json({
        success: true,
        saved: true,
        id,
        changed: result.changed,
        message: result.changed ? 'Changes saved.' : 'No metadata changes were needed.',
      });
    } catch (error) {
      const conflict =
        error instanceof QueryFailedError &&
        ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(error.driverError.code);
      // Do not expose database details, replay a mutation, or claim an uncertain commit.
      return res.status(conflict ? 409 : 500).json({
        success: false,
        message: conflict
          ? 'The update encountered a lock conflict. Refresh the record before retrying.'
          : 'Unable to confirm this dataset update. Refresh the record before retrying.',
      });
    }
  }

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
