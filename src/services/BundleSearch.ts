import { randomUUID } from 'node:crypto';
import type { SearchParams } from 'meilisearch';
import { In, MoreThan, type DataSource, type EntityManager } from 'typeorm';
import { OntologyController } from '../controllers/OntologyController.js';
import { OntologyAliases } from '../db/entities/OntologyAlias.js';
import { SearchAlias } from '../db/entities/SearchAlias.js';
import { slc_bundle_catalog } from '../db/entities/SLCBundleCatalog.js';
import { CatalogScopeError, type OntologyNode } from '../utils/catalogSearch.js';
import { BundleRelationshipService } from './BundleRelationshipService.js';
import { meilisearchService } from './MeilisearchService.js';

export const bundleFacetFields = {
  platform: 'platform_name',
  keyword: 'keywords',
  author: 'author',
  institution: 'institution',
  natural_language: 'natural_language',
  programming_language: 'programming_language',
  features: 'features',
} as const;

export type BundleFilters = Record<keyof typeof bundleFacetFields | 'query' | 'type', string>;
export type BundleSort = 'title:asc' | 'title:desc' | '';
type PagedSearch = SearchParams & { page: number; hitsPerPage: number };
const facets = ['type', ...Object.values(bundleFacetFields)];
const maxTotalHits = 1000;
const batchSize = 500;

function keywordTerm(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, ' ');
}

export function bundleSearchDocument(row: slc_bundle_catalog) {
  return {
    id: row.id,
    persistentID: row.persistentID,
    title: row.title,
    description: row.description ?? '',
    type: row.type?.trim() || null,
    platform_name: row.platform_name,
    keywords: row.keywords ?? [],
    keyword_terms: [...new Set((row.keywords ?? []).map(keywordTerm).filter(Boolean))],
    author: row.author ?? [],
    institution: row.institution ?? [],
    natural_language: row.natural_language ?? [],
    programming_language: row.programming_language ?? [],
    features: row.features ?? [],
  };
}

function ontologyAliases(db: DataSource | EntityManager) {
  return db.getRepository(OntologyAliases).find({
    where: { is_active: true, class: { is_active: true } },
    relations: { class: true },
  });
}

export class BundleSearch {
  constructor(
    private readonly db: DataSource,
    readonly uid = 'bundles',
    private readonly meili = meilisearchService,
  ) {}

  private async setup(manager: EntityManager, uid: string) {
    const synonyms = await this.meili.loadSynonymsFromFile();
    const aliases = await manager.getRepository(SearchAlias).findBy({ is_active: 1 });
    for (const { term, synonym } of aliases) this.meili.addSymmetricAlias(synonyms, term, synonym);
    for (const { alias, class: ontologyClass } of await ontologyAliases(manager)) {
      this.meili.addSymmetricAlias(synonyms, alias, ontologyClass.label.replace(/_/g, ' '));
    }
    const index = await this.meili.ensureIndex(uid);
    const task = await index.updateSettings({
      searchableAttributes: ['title', 'description', 'keywords', 'keyword_terms', 'author', 'features'],
      filterableAttributes: [...facets, 'keyword_terms'],
      sortableAttributes: ['title', 'id'],
      rankingRules: ['sort', 'words', 'typo', 'proximity', 'attribute', 'exactness'],
      pagination: { maxTotalHits },
      faceting: { maxValuesPerFacet: maxTotalHits },
      synonyms,
    });
    await this.meili.waitForTask(task.taskUid);
    return index;
  }

  async configure() {
    await new BundleRelationshipService(this.db).transaction((manager) => this.setup(manager, this.uid));
  }

  async rebuild() {
    await new BundleRelationshipService(this.db).transaction(async (manager) => {
      const staging = `${this.uid}_rebuild_${randomUUID()}`;
      try {
        const index = await this.setup(manager, staging);
        const repo = manager.getRepository(slc_bundle_catalog);
        let lastId = 0;
        for (;;) {
          const rows = await repo.find({ where: { id: MoreThan(lastId) }, order: { id: 'ASC' }, take: batchSize });
          if (!rows.length) break;
          const task = await index.addDocuments(rows.map(bundleSearchDocument));
          await this.meili.waitForTask(task.taskUid);
          lastId = rows[rows.length - 1].id;
        }
        await this.meili.ensureIndex(this.uid);
        await this.meili.swapIndexes(staging, this.uid);
      } finally {
        await this.meili.deleteIndex(staging, true);
      }
    });
  }

  async sync(ids: number[]) {
    if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
      throw new Error('Supply positive Bundle IDs to synchronize.');
    }
    // Use the same lock as Bundle writes and rebuilds. A delayed callback always reads the latest committed rows.
    await new BundleRelationshipService(this.db).transaction(async (manager) => {
      const index = await this.meili.indexFor(this.uid).fetchInfo();
      for (let offset = 0; offset < ids.length; offset += batchSize) {
        const batch = [...new Set(ids.slice(offset, offset + batchSize))];
        const rows = await manager.getRepository(slc_bundle_catalog).findBy({ id: In(batch) });
        const present = new Set(rows.map(({ id }) => id));
        const missing = batch.filter((id) => !present.has(id));
        if (rows.length) {
          await this.meili.waitForTask((await index.addDocuments(rows.map(bundleSearchDocument))).taskUid);
        }
        if (missing.length) await this.meili.waitForTask((await index.deleteDocuments(missing)).taskUid);
      }
    });
  }

  private async keywordTerms(keyword: string) {
    const term = keywordTerm(keyword);
    const [tree, aliases] = await Promise.all([
      new OntologyController(this.db).loadOntologyTree(),
      ontologyAliases(this.db),
    ]);
    const aliasTargets = new Map(
      aliases.map(({ alias, class: ontologyClass }) => [keywordTerm(alias), keywordTerm(ontologyClass.label)]),
    );
    const target = aliasTargets.get(term) ?? term;
    const terms = new Set([term, target]);
    function visit({ label, children }: OntologyNode, include = false) {
      const key = keywordTerm(label);
      const match = include || key === target;
      if (match) terms.add(key);
      children.forEach((child) => visit(child, match));
    }
    tree.forEach((node) => visit(node));
    for (const [alias, label] of aliasTargets) if (terms.has(label)) terms.add(alias);
    return [...terms];
  }

  private async options(filters: BundleFilters, sort: BundleSort) {
    const filter: string[] = [];
    if (filters.type) {
      filter.push(filters.type === 'unset' ? 'type IS NULL' : `type = ${JSON.stringify(filters.type.slice(5))}`);
    }
    for (const [param, field] of Object.entries(bundleFacetFields)) {
      const value = filters[param as keyof typeof bundleFacetFields];
      if (param !== 'keyword' && value) filter.push(`${field} = ${JSON.stringify(value)}`);
    }
    if (filters.keyword) {
      filter.push(`keyword_terms IN ${JSON.stringify(await this.keywordTerms(filters.keyword))}`);
    }
    return {
      filter,
      sort: sort ? [sort, 'id:asc'] : filters.query ? [] : ['id:asc'],
      matchingStrategy: 'all' as const,
      attributesToRetrieve: ['id'],
    };
  }

  async facetChoices() {
    const result = await this.meili.indexFor(this.uid).search('', { facets, limit: 0 });
    return result.facetDistribution ?? {};
  }

  async page(filters: BundleFilters, sort: BundleSort, page: number, hitsPerPage: number) {
    const options = await this.options(filters, sort);
    return this.meili
      .indexFor(this.uid)
      .search<{ id: number }, PagedSearch>(filters.query, { ...options, page, hitsPerPage });
  }

  async matchingRows(filters: BundleFilters, sort: BundleSort) {
    const options = await this.options(filters, sort);
    const index = this.meili.indexFor(this.uid);
    const result = await index.search<{ id: number }, PagedSearch>(filters.query, {
      ...options,
      page: 1,
      hitsPerPage: maxTotalHits,
    });
    if (result.totalHits >= maxTotalHits || result.hits.length !== result.totalHits) {
      throw new CatalogScopeError('Narrow the filters to download or select all matching Bundles.', 422);
    }
    return this.rows(result.hits);
  }

  async rows(hits: { id: number }[]) {
    if (!hits.length) return [];
    const ids = hits.map(({ id }) => id);
    const rows = await this.db.getRepository(slc_bundle_catalog).findBy({ id: In(ids) });
    if (rows.length !== hits.length) throw new Error('The Bundle search index differs from MySQL.');
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.map((id) => byId.get(id)!);
  }
}
