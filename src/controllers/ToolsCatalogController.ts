import { validate } from 'class-validator';
import { Request, Response } from 'express';
import { AppDataSource } from '../db/data-source.js';
import { ResponseUtil } from '../utils/Response.js';
import { CreateSLCToolsDTO } from '../dtos/SLCToolsDTO.js'; // Define this DTO as per your requirements
import { slc_tools_catalog } from '../db/entities/SLCToolsCatalog.js';
import { QueryFailedError } from 'typeorm';
import { CatalogScopeError, numericCatalogId } from '../utils/catalogSearch.js';
import { catalogDeletionConfirmations } from '../services/CatalogDeletionConfirmationService.js';
import {
  parseToolEditPayload,
  publicToolMetadata,
  toolEditMetadata,
  validateToolEdit,
} from '../dtos/ToolsCatalogEditDTO.js';
import { catalogReturnPath } from '../utils/catalogNavigation.js';

export class ToolsCatalogController {
  async editTool(req: Request, res: Response): Promise<Response | void> {
    res.set('Cache-Control', 'no-store');
    const id = numericCatalogId(req.params.id);
    if (id === null) return res.status(400).send('Invalid tool ID.');
    try {
      const tool = await AppDataSource.getRepository(slc_tools_catalog).findOneBy({ id });
      if (!tool) return res.status(404).send('This tool no longer exists.');
      const returnTo = catalogReturnPath(req.query.returnTo, 'tools');
      return res.render('pages/item-edit', {
        title: 'Edit Tool',
        editorCatalog: 'tools',
        metadata: toolEditMetadata(tool),
        updateURL: `/toolcatalog/item/${id}/update`,
        returnTo,
        catalogURL: /^\/toolcatalog\/?$/.test(new URL(returnTo, 'https://catalog.invalid').pathname)
          ? returnTo
          : '/toolcatalog',
      });
    } catch {
      return res.status(500).send('Unable to load the tool editor. Please try again.');
    }
  }

  async updateTool(req: Request, res: Response): Promise<Response> {
    const id = numericCatalogId(req.params.id);
    if (id === null) return res.status(400).json({ success: false, message: 'Invalid tool ID.' });
    const parsed = parseToolEditPayload(req.body);
    if ('error' in parsed)
      return res.status(400).json({ success: false, message: parsed.error, errors: { _form: [parsed.error] } });
    try {
      const result = await AppDataSource.transaction(async (manager) => {
        const repo = manager.getRepository(slc_tools_catalog);
        // Same row-lock ordering as the existing SLC editor. Deletes either
        // precede this read (404) or wait for commit. Never save/insert entities.
        const tool = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!tool) return { kind: 'missing' } as const;
        const { changes, errors } = validateToolEdit(parsed.payload, tool);
        if (Object.keys(errors).length) return { kind: 'invalid', errors } as const;
        const changed = Object.keys(changes).length > 0;
        if (changed && (await repo.update({ id }, changes)).affected !== 1) return { kind: 'missing' } as const;
        return { kind: 'saved', changed } as const;
      });
      if (result.kind === 'missing')
        return res.status(404).json({ success: false, message: 'This tool no longer exists.' });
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
      return res
        .status(conflict ? 409 : 500)
        .json({
          success: false,
          message: conflict
            ? 'The update encountered a lock conflict. Refresh the record before retrying.'
            : 'Unable to confirm this tool update. Refresh the record before retrying.',
        });
    }
  }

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
    return ResponseUtil.sendResponse(res, toolsCatalogData.map(publicToolMetadata), 200);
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
