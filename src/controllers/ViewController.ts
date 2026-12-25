import { catalogCollectionReturnPath, catalogReturnPath } from '../utils/catalogNavigation.js';
import { Request, Response } from 'express';
import { AppDataSource } from '../db/data-source.js';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';
import logger from '../utils/logger.js';
import { readFile, unlink } from 'node:fs/promises';
import { CreateSLCItemDTO } from '../dtos/SLCItemDTO.js';
import { validate } from 'class-validator';
import { ResponseUtil } from '../utils/Response.js';
import { slc_tools_catalog } from '../db/entities/SLCToolsCatalog.js';
import { dataset_catalog } from '../db/entities/DatasetCatalog.js';
import { slc_bundle_catalog } from '../db/entities/SLCBundleCatalog.js';
import { CreateDatasetCatalogDTO } from '../dtos/DatasetCatalogDTO.js';
import { reviewController } from './ReviewController.js';
import { ValidationManager } from '../services/ValidationManager.js';
import { ValidationResults } from '../db/entities/ValidationResults.js';
import { catalogRenderHelpers } from '../utils/catalogRendering.js';
import { publicToolMetadata } from '../dtos/ToolsCatalogEditDTO.js';
import { parseUploadJSON } from '../services/CatalogUpload.js';
import { uploadActor } from '../middleware/uploadAccess.js';

const validationResultsRepository = AppDataSource.getRepository(ValidationResults);
const catalogRepository = AppDataSource.getRepository(slc_item_catalog);
const validationManager = new ValidationManager(validationResultsRepository, catalogRepository);

import { SearchController } from './SearchController.js';

const searchController = new SearchController();

export class ViewController {
  async catalogView(req: Request, res: Response) {
    return searchController.searchCatalog(req, res);
  }

  async instructionsView(req: Request, res: Response) {
    res.render('pages/instructions', {
      title: 'Instructions',
    });
  }

  async homeView(req: Request, res: Response) {
    const showBundles = req.app.locals.bundlesPrototypeEnabled === true;
    try {
      const [catalogCount, slcItemCount, datasetCount] = await Promise.all([
        showBundles
          ? AppDataSource.getRepository(slc_bundle_catalog).count()
          : AppDataSource.getRepository(slc_tools_catalog).count(),
        AppDataSource.getRepository(slc_item_catalog).count(),
        AppDataSource.getRepository(dataset_catalog).count(),
      ]);
      res.render('pages/index', {
        title: 'Home',
        bundleCatalogCount: showBundles ? catalogCount : undefined,
        toolCatalogCount: showBundles ? undefined : catalogCount,
        slcItemCount,
        datasetCount,
      });
    } catch (error) {
      logger.error('Failed to load homepage catalog counts:', error);
      res.status(500).send('Catalog counts are unavailable.');
    }
  }

  async uploadView(req: Request, res: Response) {
    res.render('pages/upload', {
      title: 'Upload Data',
    });
  }
  async aboutView(req: Request, res: Response) {
    res.render('pages/about', { title: 'About' });
  }

  async toolView(req: Request, res: Response) {
    if (res.locals.isAdmin) res.set('Cache-Control', 'no-store');
    // Fetch SLC tools catalog data
    const toolsCatalog_data = await AppDataSource.getRepository(slc_tools_catalog).find({ order: { id: 'ASC' } });
    res.render('pages/toolcatalog', {
      ...catalogRenderHelpers,
      toolsCatalog: toolsCatalog_data.map(publicToolMetadata),
      title: 'Tools Catalog',
    });
  }

  async toolItemView(req: Request, res: Response) {
    if (!/^\d+$/.test(req.params.id)) {
      return res.status(400).send('Invalid tool ID');
    }

    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) {
      return res.status(400).send('Invalid tool ID');
    }

    try {
      const tool = await AppDataSource.getRepository(slc_tools_catalog).findOneBy({ id });
      if (!tool) return res.status(404).send('Tool not found');

      return res.render('pages/tool-item', {
        ...catalogRenderHelpers,
        tool: publicToolMetadata(tool),
        catalogBackURL: catalogCollectionReturnPath(req.query?.returnTo, 'tools'),
        editorReturnTo: catalogReturnPath(req.originalUrl, 'tools'),
        title: tool.platform_name,
      });
    } catch (error) {
      logger.error('Failed to fetch tool catalog item:', error);
      return res.status(500).send('Internal Server Error');
    }
  }

  async datasetCatalogView(req: Request, res: Response) {
    if (res.locals.isAdmin) res.set('Cache-Control', 'no-store');
    try {
      const datasetCatalog_data = await AppDataSource.getRepository(dataset_catalog).find({ order: { id: 'ASC' } });
      res.render('pages/datasetcatalog', {
        ...catalogRenderHelpers,
        datasets: datasetCatalog_data,
        title: 'Dataset Catalog',
      });
    } catch (error) {
      logger.error('Failed to fetch dataset catalog data:', error);
      res.status(500).send('Internal Server Error');
    }
  }

  async datasetItemView(req: Request, res: Response) {
    if (res.locals.isAdmin) res.set('Cache-Control', 'no-store');
    if (!/^\d+$/.test(req.params.id)) {
      return res.status(400).send('Invalid dataset ID');
    }

    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) {
      return res.status(400).send('Invalid dataset ID');
    }

    try {
      const dataset = await AppDataSource.getRepository(dataset_catalog).findOneBy({ id });
      if (!dataset) return res.status(404).send('Dataset not found');

      const datasetTitle = dataset.title?.trim() || dataset.dataset_name?.trim() || 'Dataset';

      return res.render('pages/dataset-item', {
        dataset,
        datasetTitle,
        catalogBackURL: catalogCollectionReturnPath(req.query?.returnTo, 'datasets'),
        editorReturnTo: catalogReturnPath(req.originalUrl, 'datasets'),
        title: datasetTitle,
      });
    } catch (error) {
      logger.error('Failed to fetch dataset catalog item:', error);
      return res.status(500).send('Internal Server Error');
    }
  }

  async uploadPost(req: Request, res: Response) {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    try {
      const actor = uploadActor(req);
      if (!actor) return res.status(403).json({ error: 'Upload access required.' });
      const input = parseUploadJSON(await readFile(req.file.path, 'utf-8'));
      const uuid = reviewController.startJob(input, actor);
      return res.redirect(303, `/review/${uuid}`);
    } catch (error) {
      if (error instanceof SyntaxError) return res.status(400).json({ error: 'The upload is malformed JSON.' });
      logger.error('Error processing upload:', error);
      return res.status(500).json({ error: 'Internal Server Error' });
    } finally {
      await unlink(req.file.path).catch((error) => logger.error('Could not remove temporary upload', error));
    }
  }

  async approveAll(req: Request, res: Response) {
    let jsonArray;
    try {
      if (typeof req.body?.data !== 'string') return res.status(400).send('Approval data is required.');
      jsonArray = parseUploadJSON(req.body.data);
    } catch {
      return res.status(400).send('Approval data is malformed JSON.');
    }

    let processedCount = 0;
    const itemsToClassify: CreateSLCItemDTO[] = [];

    for (const input of jsonArray) {
      let dto, repo;

      if (!input || typeof input !== 'object' || Array.isArray(input)) continue;
      const item = input as Record<string, unknown>;
      if (typeof item.exercise_name !== 'string' || !item.exercise_name.trim()) continue;

      switch (item.catalog_type) {
        case 'SLCItemCatalog': {
          logger.info('SLCItemCatalog called with data, logger');
          dto = new CreateSLCItemDTO();
          Object.assign(dto, item);
          repo = AppDataSource.getRepository(slc_item_catalog);
          itemsToClassify.push(dto); // Add to classification list
          break;
        }

        case 'DatasetCatalog': {
          const dto = new CreateDatasetCatalogDTO();
          Object.assign(dto, item);
          const validationErrors = await validate(dto);
          if (validationErrors.length > 0) {
            logger.error(`Validation errors for ${item.catalog_type}:`, validationErrors);
            continue; // Skip this item if validation fails
          }
          const repo = AppDataSource.getRepository(dataset_catalog);
          const catalogItem = repo.create(dto);
          await repo.save(catalogItem);
          processedCount++;
          break;
        }

        default:
          logger.warn(`Unrecognized catalog type: ${item.catalog_type}`);
          continue; // Skip this item
      }

      // Common validation and saving logic for the catalog types
      if (dto && repo) {
        const validationErrors = await validate(dto);
        if (validationErrors.length > 0) {
          logger.error(`Validation errors for ${item.catalog_type}:`, validationErrors);
        } else {
          const catalogItem = repo.create(dto);
          await repo.save(catalogItem);
          processedCount++;
        }
      }
    }

    // Proceed to store and classify items after processing all entries
    if (itemsToClassify.length > 0) {
      logger.info('calling storeAndClassifyItems');
      const categoryReport = await validationManager.generateCategoryReport(itemsToClassify);
      await validationManager.storeAndClassifyItems(categoryReport);
    }

    return ResponseUtil.sendResponse(res, `${processedCount} entries processed successfully`, 201);
  }

  profileView(req: Request, res: Response) {
    // res.render('pages/profile', { title: 'Profile', user: JSON.stringify(req.oidc.user, null, 2) });
    res.render('pages/profile', { title: 'Profile' });
  }

  async rejectAll(req: Request, res: Response) {
    return res.redirect('/upload');
  }

  /* async itemViewByName(req: Request, res: Response) {
    const { name } = req.params;

    try {
      const item = await AppDataSource.getRepository(slc_item_catalog).findOneBy({
        exercise_name: decodeURIComponent(name),
      });

      if (!item) {
        return res.status(404).render('pages/notfound', { title: 'Item Not Found' });
      }

      res.render('pages/item', { item, title: 'Item View' });
    } catch (error) {
      return res.status(500).send('Internal Server Error');
    }
  }*/
}
export async function downloadValidationResults(req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  try {
    const repo = AppDataSource.getRepository(ValidationResults);
    const results = await repo.find({ relations: ['item'] });

    res.setHeader('Content-Disposition', 'attachment; filename="validation_results.json"');
    res.setHeader('Content-Type', 'application/json');
    res.send(JSON.stringify(results, null, 2));
  } catch (error) {
    console.error('Error downloading validation results:', error);
    res.status(500).send('Failed to download results');
  }
}
