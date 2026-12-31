import { MeiliSearch, Index } from 'meilisearch';
import 'dotenv/config';
import fs from 'fs/promises';
import path from 'path';

export class MeilisearchService {
  private client: MeiliSearch;
  private index: Index;

  constructor(
    config: ConstructorParameters<typeof MeiliSearch>[0] = {
      host: process.env.MEILISEARCH_HOST || 'http://meilisearch:7700',
      apiKey: process.env.MEILI_MASTER_KEY,
    },
  ) {
    this.client = new MeiliSearch(config);

    this.index = this.client.index('catalog');
  }

  indexFor(uid: string) {
    return this.client.index(uid);
  }

  async latestIndexTask(uid: string) {
    return (await this.client.tasks.getTasks({ indexUids: [uid], limit: 1 })).results[0];
  }

  async waitForTask(taskUid: number, ignoreCode?: string) {
    const task = await this.client.tasks.waitForTask(taskUid, { timeout: 60_000, interval: 100 });
    if (task.status !== 'succeeded' && (!ignoreCode || task.error?.code !== ignoreCode)) {
      throw new Error(`Meilisearch task ${taskUid}: ${task.error?.message ?? task.status}`);
    }
  }

  async ensureIndex(uid: string) {
    const index = this.indexFor(uid);
    try {
      await index.fetchInfo();
    } catch (error) {
      if ((error as Error & { cause?: { code?: string } }).cause?.code !== 'index_not_found') throw error;
      await this.waitForTask((await this.client.createIndex(uid, { primaryKey: 'id' })).taskUid, 'index_already_exists');
      await index.fetchInfo();
    }
    if (index.primaryKey !== 'id') throw new Error(`Unexpected primary key for ${uid}`);
    return index;
  }

  async swapIndexes(left: string, right: string) {
    await this.waitForTask((await this.client.swapIndexes([{ indexes: [left, right], rename: false }])).taskUid);
  }

  async indexCatalogItems(items: object[], waitForCompletion = false) {
    try {
      const task = await this.index.addDocuments(items, { primaryKey: 'id' });
      console.log(`Meilisearch: Indexing task submitted. Task ID: ${task.taskUid}`);
      if (waitForCompletion) {
        const completed = await this.client.tasks.waitForTask(task.taskUid, { timeout: 10000, interval: 100 });
        if (completed.status !== 'succeeded') throw new Error('Meilisearch indexing task did not succeed');
      }
      return task;
    } catch (error) {
      console.error('Meilisearch: Error indexing documents:', error);
      throw error;
    }
  }

  async deleteDocument(id: string | number, waitForCompletion = false) {
    try {
      const task = await this.index.deleteDocument(id);
      console.log(`Meilisearch: Deletion task submitted for ID ${id}. Task ID: ${task.taskUid}`);
      if (waitForCompletion) await this.confirmDeletion(task.taskUid);
      return task;
    } catch (error) {
      console.error('Meilisearch: Error deleting document:', error);
      throw error;
    }
  }

  async deleteDocuments(ids: number[], waitForCompletion = false) {
    if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      throw new Error('Explicit positive numeric document IDs are required.');
    }
    const task = await this.index.deleteDocuments([...new Set(ids)]);
    if (waitForCompletion) await this.confirmDeletion(task.taskUid);
    return task;
  }

  private async confirmDeletion(taskUid: number) {
    const completed = await this.client.tasks.waitForTask(taskUid, { timeout: 10000, interval: 100 });
    if (completed.status !== 'succeeded') throw new Error('Meilisearch deletion task did not succeed');
  }

  async deleteItem(id: number) {
    await this.index.deleteDocument(id);
  }

  async deleteIndex(indexName: string, waitForCompletion = false) {
    try {
      const task = await this.client.deleteIndex(indexName);
      if (waitForCompletion) await this.waitForTask(task.taskUid, 'index_not_found');
      console.log(`Meilisearch: Index "${indexName}" deleted`);
    } catch (error) {
      const code = (error as { code?: string; cause?: { code?: string } } | null)?.code ??
        (error as { cause?: { code?: string } } | null)?.cause?.code;
      if (code !== 'index_not_found') throw error;
    }
  }

  async search(query: string) {
    try {
      const searchResults = await this.index.search(query, {
        limit: 1000,
        matchingStrategy: 'all',
      });
      return searchResults.hits;
    } catch (error) {
      console.error('Meilisearch: Error performing search:', error);
      throw error;
    }
  }

  /** Read-only verification for destructive-scope resolution. Normal public search keeps its existing API.
   * Finite pagination provides totalHits, but that total is itself capped by maxTotalHits.
   * Documents pagination audits index coverage; it is not used to bypass the search ceiling.
   */
  async searchScope(query: string, databaseCount: number) {
    const taskQuery = { indexUids: ['catalog'], limit: 1 };
    const before = await this.client.tasks.getTasks(taskQuery);
    const settings = await this.index.getSettings();
    const response = await this.index.search(query, { page: 1, hitsPerPage: 1000, matchingStrategy: 'all' });
    const reasons: string[] = [];
    const ceiling = settings.pagination?.maxTotalHits;
    if (
      !Number.isSafeInteger(ceiling) ||
      !ceiling ||
      ceiling < 1 ||
      !Number.isSafeInteger(response.totalHits) ||
      response.totalHits < 0 ||
      response.totalHits >= Math.min(ceiling, 1000) ||
      response.hits.length !== response.totalHits
    ) {
      reasons.push('Search completeness cannot be established below the result ceiling.');
    }
    if (settings.distinctAttribute) reasons.push('A distinct search attribute can omit matching records.');
    // A search can return HTTP 200 after its time budget expires. null uses Meilisearch's 1500 ms default.
    const cutoff = settings.searchCutoffMs ?? 1500;
    if (
      !Number.isSafeInteger(response.processingTimeMs) ||
      response.processingTimeMs < 0 ||
      !Number.isSafeInteger(cutoff) ||
      cutoff < 1 ||
      response.processingTimeMs >= cutoff
    ) {
      reasons.push('Search timing does not establish completion before its cutoff.');
    }
    const documents: Record<string, unknown>[] = [];
    if (!reasons.length) {
      // Bound the audit to the database snapshot. A different index size already proves a discrepancy.
      do {
        const page = await this.index.getDocuments({ offset: documents.length, limit: 1000 });
        if (
          page.total !== databaseCount ||
          (!page.results.length && documents.length < page.total) ||
          documents.length + page.results.length > page.total
        ) {
          reasons.push('The index document collection does not match the database snapshot.');
          break;
        }
        documents.push(...page.results);
      } while (documents.length < databaseCount);
    }
    const active = await this.client.tasks.getTasks({ ...taskQuery, statuses: ['enqueued', 'processing'] });
    const after = await this.client.tasks.getTasks(taskQuery);
    const latest = (tasks: typeof before) => tasks.results[0];
    if (
      latest(before)?.uid !== latest(after)?.uid ||
      latest(before)?.status !== latest(after)?.status ||
      (latest(after) && latest(after)?.status !== 'succeeded') ||
      active.results.length
    ) {
      reasons.push('Index tasks are pending, unsuccessful, or changed during verification.');
    }
    return {
      hits: response.hits,
      documents,
      searchableAttributes: settings.searchableAttributes,
      complete: reasons.length === 0,
      reasons,
    };
  }

  async setupSettings() {
    await this.index.updateSettings({
      searchableAttributes: ['keywords', 'features', 'title', 'description', 'author'],
      rankingRules: ['words', 'typo', 'proximity', 'attribute', 'exactness'],
      typoTolerance: {
        minWordSizeForTypos: {
          oneTypo: 4,
        },
      },
      pagination: {
        maxTotalHits: 1000,
      },
    });
  }

  private normalizeAlias(term: string): string {
    return term.trim().toLowerCase();
  }

  addSymmetricAlias(map: Record<string, string[]>, leftRaw: string, rightRaw: string) {
    const left = this.normalizeAlias(leftRaw);
    const right = this.normalizeAlias(rightRaw);
    if (!left || !right || left === right) return;

    if (!map[left]) map[left] = [];
    if (!map[right]) map[right] = [];

    if (!map[left].includes(right)) map[left].push(right);
    if (!map[right].includes(left)) map[right].push(left);
  }

  private resolveAliasesPath(): string {
    const configured = process.env.MEILI_SYNONYMS_FILE;
    if (configured) {
      return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured);
    }
    return path.resolve(process.cwd(), 'src/scripts/search/synonyms.txt');
  }

  async loadSynonymsFromFile(): Promise<Record<string, string[]>> {
    const sourcePath = this.resolveAliasesPath();
    const fallbackDistPath = path.resolve(process.cwd(), 'dist/scripts/search/synonyms.txt');

    let synonymsPath = sourcePath;
    try {
      await fs.access(sourcePath);
    } catch {
      synonymsPath = fallbackDistPath;
    }

    try {
      await fs.access(synonymsPath);
    } catch {
      throw new Error(
        `Synonyms file not found. Checked: ${sourcePath} and ${fallbackDistPath}. ` +
          'Set MEILI_SYNONYMS_FILE to override.',
      );
    }

    const raw = await fs.readFile(synonymsPath, 'utf8');
    const map: Record<string, string[]> = Object.create(null);
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));

    for (const line of lines) {
      if (line.includes('<->')) {
        const [left, right] = line.split('<->').map((part) => part.trim());
        this.addSymmetricAlias(map, left, right);
        continue;
      }

      if (line.includes('=>')) {
        const [left, rightList] = line.split('=>').map((part) => part.trim());
        const rights = rightList
          .split(',')
          .map((term) => term.trim())
          .filter(Boolean);
        for (const right of rights) {
          this.addSymmetricAlias(map, left, right);
        }
        continue;
      }

      const group = line
        .split(',')
        .map((term) => term.trim())
        .filter(Boolean);
      for (let i = 0; i < group.length; i += 1) {
        for (let j = i + 1; j < group.length; j += 1) {
          this.addSymmetricAlias(map, group[i], group[j]);
        }
      }
    }

    return map;
  }

  async syncSynonyms() {
    try {
      const synonymMap = await this.loadSynonymsFromFile();

      console.log('Uploading synonyms to Meilisearch...');
      await this.index.updateSettings({
        synonyms: synonymMap,
      });

      console.log(`Synonym sync complete. ${Object.keys(synonymMap).length} terms configured.`);
    } catch (error) {
      console.error('Failed to sync synonyms:', error);
    }
  }
}

export const meilisearchService = new MeilisearchService();
