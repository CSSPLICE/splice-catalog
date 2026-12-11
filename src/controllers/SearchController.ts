import { Request, Response } from 'express';
import { LiveUsageBotProtection, liveUsageBotProtection } from '../services/LiveUsageBotProtection.js';
import { AppDataSource } from '../db/data-source.js';
import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';
import { slc_tools_catalog } from '../db/entities/SLCToolsCatalog.js';
import { dataset_catalog } from '../db/entities/DatasetCatalog.js';
import { meilisearchService } from '../services/MeilisearchService.js';
import { SearchStatisticsService } from '../services/SearchStatisticsService.js';
import { parseSearchQuery } from '../utils/searchQuery.js';
import { catalogRenderHelpers } from '../utils/catalogRendering.js';
import { catalogReturnPath } from '../utils/catalogNavigation.js';
import { publicToolMetadata } from '../dtos/ToolsCatalogEditDTO.js';
import { OntologyController } from './OntologyController.js';
import {
  FILTER_FIELDS,
  CatalogScopeError,
  catalogFieldValues,
  catalogFingerprint,
  filterCatalogItems,
  normalizeCatalogItem,
  numericCatalogId,
  parseCatalogCriteria,
  type CatalogRecord,
} from '../utils/catalogSearch.js';

const searchStatisticsService = new SearchStatisticsService();

const catalogMap: { [key: string]: typeof slc_item_catalog | typeof slc_tools_catalog | typeof dataset_catalog } = {
  items: slc_item_catalog,
  tools: slc_tools_catalog,
  datasets: dataset_catalog,
};

export class SearchController {
  constructor(private protection: LiveUsageBotProtection = liveUsageBotProtection) {}
  /** The sole matching path for HTML, interactive filtering, and future bulk previews.
   * Strict verification is the default. Public display may use capped search hits,
   * but those results are explicitly unsuitable as destructive scope authority.
   */
  async resolveMatchingItems(parameters: Record<string, unknown>, verifyCompleteness = true) {
    const criteria = parseCatalogCriteria(parameters);
    const tree = criteria.selectedFilters.keywords.length ? await new OntologyController().loadOntologyTree() : [];
    const reasons: string[] = [];
    const repo = AppDataSource.getRepository(slc_item_catalog);
    let items: object[];
    if (!criteria.query) {
      items = await repo.find();
    } else if (!verifyCompleteness) {
      items = await meilisearchService.search(criteria.query);
      reasons.push('Public text-search results have not been verified for destructive use.');
    } else {
      const database = await repo.find();
      const search = await meilisearchService.searchScope(criteria.query, database.length);
      reasons.push(...search.reasons);
      const byId = new Map(database.map((item) => [numericCatalogId(item.id), item]));
      const indexed = new Map(search.documents.map((item) => [numericCatalogId(item.id), item]));
      const attributes = search.searchableAttributes;
      const fields = [
        ...new Set(['id', 'persistentID', ...FILTER_FIELDS.map((field) => field.itemField), ...(attributes || [])]),
      ];
      const projection = (item: object) => {
        const record = { ...item, id: numericCatalogId((item as CatalogRecord).id) } as CatalogRecord;
        return attributes?.includes('*') ? record : Object.fromEntries(fields.map((field) => [field, record[field]]));
      };
      if (!attributes?.length || attributes.some((field) => field !== '*' && !/^[a-zA-Z_]+$/.test(field))) {
        reasons.push('Searchable attributes could not be verified against catalog fields.');
      }
      if (
        search.complete &&
        (byId.has(null) ||
          indexed.has(null) ||
          byId.size !== database.length ||
          indexed.size !== search.documents.length ||
          byId.size !== indexed.size ||
          new Set(search.hits.map((hit) => numericCatalogId(hit.id))).size !== search.hits.length ||
          database.some((item) => {
            const document = indexed.get(numericCatalogId(item.id));
            return !document || catalogFingerprint(projection(document)) !== catalogFingerprint(projection(item));
          }) ||
          search.hits.some((hit) => {
            const document = indexed.get(numericCatalogId(hit.id));
            return !document || catalogFingerprint(projection(document)) !== catalogFingerprint(projection(hit));
          }))
      ) {
        reasons.push('Missing, stale, duplicate, or malformed indexed records prevent a complete scope.');
      }
      const snapshot = (records: object[]) =>
        catalogFingerprint(
          [...records].sort((a, b) => Number((a as CatalogRecord).id) - Number((b as CatalogRecord).id)),
        );
      if (snapshot(database) !== snapshot(await repo.find())) {
        reasons.push('Catalog records changed during search verification.');
      }
      // Use current MySQL entities in search ranking order, never stale indexed metadata as deletion authority.
      items = search.hits.flatMap((hit) => {
        const item = byId.get(numericCatalogId(hit.id));
        return item ? [item] : [];
      });
    }
    const unique = new Map<number, CatalogRecord>();
    for (const raw of items) {
      const item = normalizeCatalogItem(raw);
      const id = numericCatalogId(item.id);
      if (id === null) {
        reasons.push('Catalog results contain an invalid numeric identifier.');
        continue;
      }
      item.id = id;
      if (unique.has(id) && catalogFingerprint(unique.get(id)) !== catalogFingerprint(item)) {
        reasons.push('Catalog results contain conflicting duplicate identifiers.');
      }
      unique.set(id, item);
    }
    const results = filterCatalogItems([...unique.values()], criteria, tree);
    const ids = results.map((item) => item.id as number);
    return {
      criteria,
      results,
      ids,
      count: ids.length,
      complete: reasons.length === 0,
      reasons: [...new Set(reasons)],
    };
  }

  /** Phase 2 must use this entry point, rather than browser results or display counts. */
  async resolveAllMatchingIds(parameters: Record<string, unknown>) {
    const scope = await this.resolveMatchingItems(parameters);
    if (!scope.complete) throw new CatalogScopeError(scope.reasons.join(' '), 409);
    // Return the same verified metadata so a deletion preview can freeze it without a second, racing lookup.
    return { ids: scope.ids, count: scope.count, criteria: scope.criteria, records: scope.results };
  }

  async searchCatalog(req: Request, res: Response) {
    try {
      const scope = await this.resolveMatchingItems(req.query, false);
      const { filterSections } = await this.getFilterContext(req.query);
      return res.render('pages/search', {
        ...catalogRenderHelpers,
        catalogReturnTo: catalogReturnPath(req.originalUrl || '/catalog'),
        results: scope.results,
        currentPage: 1,
        totalPages: 1,
        query: scope.criteria.query,
        selectedFilters: scope.criteria.selectedFilters,
        filterSections,
        title: 'Search Results',
      });
    } catch (error) {
      // A failed text search or ontology lookup must never broaden to all database records.
      return res
        .status(error instanceof CatalogScopeError ? error.status : 503)
        .send(error instanceof CatalogScopeError ? error.message : 'Catalog search is temporarily unavailable.');
    }
  }

  // Reuse the public catalog's sidebar data for its read-only editor preview.
  async getFilterContext(query: Request['query']) {
    const allCatalogItems = await AppDataSource.getRepository(slc_item_catalog).find();
    const filterSections = FILTER_FIELDS.map((field) => {
      const choices = [
        ...new Set(
          allCatalogItems
            .flatMap((item) => catalogFieldValues(item[field.itemField], field.key === 'keywords'))
            .filter(Boolean),
        ),
      ].sort((left, right) => left.localeCompare(right));

      if (field.key === 'features' && !choices.includes('Untagged')) {
        choices.push('Untagged');
      }

      return {
        key: field.key,
        label: field.label,
        type: field.type,
        choices: field.type === 'ontology' ? [] : choices,
      };
    });

    return {
      filterSections,
      selectedFilters: parseCatalogCriteria(query).selectedFilters,
    };
  }

  searchCatalogAPI(req: Request, res: Response) {
    return this.searchJson(req, res, true);
  }

  async searchCatalogResults(req: Request, res: Response) {
    try {
      const scope = await this.resolveMatchingItems(req.query, false);
      return res.json({
        results: scope.results,
        scope: { count: scope.count, complete: scope.complete, reasons: scope.reasons, criteria: scope.criteria },
      });
    } catch (error) {
      return res.status(error instanceof CatalogScopeError ? error.status : 503).json({
        error: error instanceof CatalogScopeError ? error.message : 'Catalog search is temporarily unavailable.',
      });
    }
  }

  private async searchJson(req: Request, res: Response, publicApi: boolean) {
    const { query, error } = parseSearchQuery(req.query.terms);
    if (error) return res.status(400).json({ error });
    const catalogName = publicApi ? req.params.catalog : 'items';
    if (!Object.hasOwn(catalogMap, catalogName)) return res.status(404).json({ error: 'Unknown catalog' });
    // Only SLC items are indexed. Do not silently return SLC hits for tool/dataset searches.
    if (query && catalogName !== 'items') {
      return res.status(400).json({ error: 'Full-text search is currently supported only for the items catalog.' });
    }
    try {
      const results = (
        query
          ? await meilisearchService.search(query)
          : await AppDataSource.getRepository(catalogMap[catalogName]).find()
      ).map((item) =>
        normalizeCatalogItem(catalogName === 'tools' ? publicToolMetadata(item as slc_tools_catalog) : item),
      );
      if (publicApi && query) {
        try {
          const decision = this.protection.classifyApi(
            req.ip || req.socket?.remoteAddress || 'unknown',
            req.get?.('user-agent') || '',
          );
          res.setHeader('X-Usage-Decision', decision.decision);
          res.setHeader('X-Usage-Reason', decision.reason);
          res.setHeader('X-Usage-Counted', 'false');
          if (decision.decision === 'ACCEPT') {
            await searchStatisticsService.recordSearch({
              source: 'API',
              query,
              catalogType: 'SLC_ITEM',
              resultCount: results.length,
            });
            res.setHeader('X-Usage-Counted', 'true');
          }
        } catch {
          res.setHeader('X-Usage-Decision', 'REVIEW');
          res.setHeader('X-Usage-Reason', 'ANALYTICS_UNAVAILABLE');
          res.setHeader('X-Usage-Counted', 'false');
          // A completed search remains successful if analytics storage is unavailable.
          console.error('Failed to record public API search analytics');
        }
      }
      return res.json({ results });
    } catch {
      console.error('Search retrieval failed');
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  async exportSearchResults(req: Request, res: Response) {
    try {
      const repo = AppDataSource.getRepository(slc_item_catalog);
      const results = await repo.find();

      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', 'attachment; filename="catalog.json"');

      return res.send(JSON.stringify(results, null, 2));
    } catch (err) {
      console.error('Error exporting catalog:', err);
      return res.status(500).json({ message: 'Failed to export catalog' });
    }
  }
}
