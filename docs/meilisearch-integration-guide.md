# Meilisearch developer integration guide

MySQL stores the authoritative catalog records. Meilisearch holds a searchable copy. Use the numeric database ID to connect search hits, detail pages, and synchronization jobs.

Content uses the `catalog` index. Bundles uses `bundles` through [BundleSearch.ts](../src/services/BundleSearch.ts). Follow [Meilisearch setup](meilisearch.md) for connection settings and the [Bundle relationship guide](bundle-relationships.md) for public catalog availability.

## Register an index and configure its attributes

Choose a stable UID for each catalog. Use [MeilisearchService.ts](../src/services/MeilisearchService.ts) to share the SDK connection and wait for tasks. `ensureIndex` creates the index with primary key `id` and checks existing indexes.

For a new catalog, put its settings in a catalog-specific service. Call `updateSettings` on the registered index and wait for the settings task before serving queries.

| Setting | Bundle fields |
| --- | --- |
| Searchable | Title, description, keywords, normalized keyword terms, author, features |
| Filterable | Type, platform, keywords, normalized keyword terms, author, institution, natural language, programming language, features |
| Sortable | Title and ID |

Searchable fields supply text matches. Filterable fields support constraints and facets. Sortable fields support explicit ordering. Bundles puts the `sort` ranking rule first so a requested title sort takes precedence over relevance.

## Transform database rows

Project fields explicitly. [bundleSearchDocument](../src/services/BundleSearch.ts) uses empty strings or arrays for missing searchable values and `null` for an unspecified type. It preserves the provider's keywords and stores normalized terms separately.

In code that already loaded a Bundle row, use the same mapper as the rebuild and write paths.

```ts
import { bundleSearchDocument } from '../services/BundleSearch.js';

const document = bundleSearchDocument(bundle);
```

Read source rows from MySQL. The [Bundle demonstration](../src/services/bundlePrototypeDemo.ts) is composed in the route outside the index. Use `addDocuments` for full replacements so removed fields disappear on update.

## Synchronize inserts, updates, and deletes

[BundleService.ts](../src/services/BundleService.ts) calls search synchronization after a successful MySQL commit. `BundleSearch.sync(ids)` reloads those IDs, replaces present documents, deletes missing ones, and checks task completion.

Bundle writes, sync, and rebuild share the existing MySQL advisory lock. A delayed callback reads committed state under that lock. A rolled-back transaction never dispatches sync.

[importLocalBundles.ts](../src/scripts/importLocalBundles.ts) uses the same upsert path in apply mode. Membership-only edits need no reindex because the document contains Bundle metadata. Reindex affected IDs if a future document includes relationship fields.

## Search, filter, and paginate

[The Bundle route](../src/routes/bundleCatalog.ts) validates page and size, maps filter names, and passes criteria to `BundleSearch.page`. Meilisearch applies filters before paging. `rows` hydrates the returned IDs from MySQL in search order.

```ts
import { BundleSearch, type BundleFilters } from '../services/BundleSearch.js';

const search = new BundleSearch(db);
const filters: BundleFilters = {
  query: 'trees', type: '', platform: 'OpenDSA', keyword: '',
  author: '', institution: '', natural_language: '', programming_language: '', features: '',
};
const result = await search.page(filters, 'title:asc', 1, 25);
const rows = await search.rows(result.hits);
```

Build SDK filters from allowlisted fields and quoted values. Bundles maps the missing type choice to `type IS NULL`. Use `totalHits` and keep the query and filters in page links.

Use the same criteria for downloads and selection. Bundles verifies batches against a MySQL snapshot and exports up to 5,000 matches. See the [catalog export guide](catalog-exports.md) for limits and safeguards.

## Reuse ontology and search aliases

[BundleMetadata.ts](../src/services/BundleMetadata.ts) validates provider keywords against the active vocabulary. Bundle search normalizes case, whitespace, and underscores in a derived field. Its keyword filter follows the [existing ontology tree](../src/controllers/OntologyController.ts) and active aliases.

The Bundle index merges synonyms from the shared [synonyms file](../src/scripts/search/synonyms.txt), active `search_aliases` records, and active ontology aliases. Content keeps using its file-based synonym sync.

After changing a search alias or shared synonyms file, run the settings command for the target index. Bundle keyword filter expansion reads the current ontology and aliases when the filter is used.

## Initialize, rebuild, and recover

Run these in the development Compose stack. The [Bundle search command](../src/scripts/rebuildBundleSearch.ts) targets the configured MySQL and Meilisearch services.

```sh
# Create or rebuild the index from MySQL.
docker compose --profile catalog exec catalog yarn search:bundles

# Apply settings and synonyms without refreshing documents.
docker compose --profile catalog exec catalog yarn search:bundles --configure

# Retry specific IDs after a committed write. Missing rows remove documents.
docker compose --profile catalog exec catalog yarn search:bundles --id 42 --id 43
```

Rebuild loads rows in ID order into a temporary index, waits for each batch, then swaps indexes and removes the old copy. Repeating a rebuild keeps one document per MySQL ID.

Log the index and affected IDs for failed synchronization. Bundle upserts report `searchSynced: false` after a committed write. Retry search by ID. Rebuild if many records drift or the process exits before sync.

The Bundle routes return HTTP 503 when search is unavailable. Details continue to read MySQL. A failed query never widens the matching scope.

## Write integration tests

Use disposable MySQL and Meilisearch instances with dedicated loopback ports. Keep schemas and indexes unique to the test run. Arrange cleanup for both services.

[bundle-search-mysql.test.mjs](../tests/bundle-search-mysql.test.mjs) tests real settings, rebuilds, paging, aliases, writes, rollback, and recovery. [bundle-public-prototype.test.mjs](../tests/bundle-public-prototype.test.mjs) checks the route, download, and browser flows.

```sh
DOTENV_CONFIG_PATH=/dev/null LIVE_USAGE_MODE=off MEILISEARCH_HOST=http://127.0.0.1:1 \
BUNDLES_TEST_MYSQL=disposable BUNDLES_TEST_MYSQL_MANAGED=1 BUNDLES_TEST_MEILI=disposable \
TS_NODE_EXPERIMENTAL_RESOLVER=true TS_NODE_TRANSPILE_ONLY=true \
  node --loader ts-node/esm --test tests/bundle-search-mysql.test.mjs
```

The test uses local Docker images `mysql:8` and `getmeili/meilisearch:v1.35.0`. Run the existing Content search scope and deletion tests when changing the shared service.

## Troubleshoot

| Symptom | Check |
| --- | --- |
| Index missing or unavailable | Check `MEILISEARCH_HOST`, `MEILI_MASTER_KEY`, and `/health`. Run the rebuild against the intended catalog database. |
| Filter or sort returns an error | Check the requested attribute and the settings task for the queried index. |
| Record is missing or stale | Compare the MySQL row with the indexed document and retry by numeric ID. Check failed tasks before rebuilding. |
| Old record survives a backfill | Use a rebuild to replace the whole index. Upserting current rows alone leaves stale IDs. |
| Bundles still stop at 1,000 | Run a Bundle index rebuild to apply the current pagination settings and export verification fields. |
| Synonym has no effect | Check whether the alias is active and run the settings sync for that catalog. |
