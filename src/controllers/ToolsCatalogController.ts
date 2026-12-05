import { validate } from 'class-validator';
import { Request, Response } from 'express';
import { AppDataSource } from '../db/data-source.js';
import { ResponseUtil } from '../utils/Response.js';
import { CreateSLCToolsDTO } from '../dtos/SLCToolsDTO.js'; // Define this DTO as per your requirements
import { slc_tools_catalog } from '../db/entities/SLCToolsCatalog.js';
import { QueryFailedError } from 'typeorm';
import { CatalogScopeError, numericCatalogId } from '../utils/catalogSearch.js';
import { catalogDeletionConfirmations } from '../services/CatalogDeletionConfirmationService.js';

export class ToolsCatalogController {
  async previewBulkDeletion(req: Request, res: Response): Promise<Response> {
    try {
      return res.json(await catalogDeletionConfirmations.preview('tools', req.oidc?.user?.sub, req.body));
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
      return res.json(await catalogDeletionConfirmations.execute('tools', req.oidc?.user?.sub, req.body));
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

  async deleteToolsCatalogItem(req: Request, res: Response): Promise<Response> {
    const id = numericCatalogId(req.params.id);
    if (id === null) return res.status(400).json({ success: false, message: 'Invalid tool ID.' });

    try {
      const result = await AppDataSource.transaction(async (manager) => {
        // Lock the current row through removal/commit; never select a repository from request input.
        const repo = manager.getRepository(slc_tools_catalog);
        const tool = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!tool) return null;
        const title = tool.platform_name?.trim() || 'Tool';
        await repo.remove(tool);
        return { title };
      });
      if (!result) return res.status(404).json({ success: false, message: 'This tool no longer exists.' });
      return res.json({ success: true, deleted: true, id, message: `Deleted tool “${result.title}”.` });
    } catch (error) {
      if (
        error instanceof QueryFailedError &&
        ['ER_ROW_IS_REFERENCED', 'ER_ROW_IS_REFERENCED_2'].includes(error.driverError.code)
      ) {
        return res.status(409).json({ success: false, message: 'Related records prevent deletion of this tool.' });
      }
      console.error('Tools Catalog Deletion Error:', error);
      return res.status(500).json({
        success: false,
        message: 'Tool deletion could not be confirmed. Refresh the catalog before retrying.',
      });
    }
  }

  async getToolsCatalog(req: Request, res: Response): Promise<Response> {
    const toolsCatalogData = await AppDataSource.getRepository(slc_tools_catalog).find();
    return ResponseUtil.sendResponse(res, toolsCatalogData, 200);
  }

  async createToolsCatalogItem(req: Request, res: Response): Promise<Response> {
    try {
      const toolsCatalogData = req.body;

      // Assign default values, might serve from a utility file soon
      toolsCatalogData.tool_description = toolsCatalogData.tool_description || 'No tool description';
      toolsCatalogData.keywords = toolsCatalogData.keywords || 'no, Keywords';
      toolsCatalogData.contact_email = toolsCatalogData.contact_email || 'default@email.com';

      const dto = new CreateSLCToolsDTO();
      Object.assign(dto, toolsCatalogData);

      console.time('DTO Validation');
      const errors = await validate(dto);
      console.timeEnd('DTO Validation');

      if (errors.length > 0) {
        return ResponseUtil.sendError(res, 'Invalid data', 400, errors);
      }

      const repo = AppDataSource.getRepository(slc_tools_catalog);
      const toolsCatalogItem = repo.create(toolsCatalogData);
      await repo.save(toolsCatalogItem);
      return ResponseUtil.sendResponse(res, toolsCatalogItem, 201);
    } catch (error) {
      console.error('Error in saving tool:', error);
      return ResponseUtil.sendError(res, 'Server Error', 500, error);
    }
  }
}
