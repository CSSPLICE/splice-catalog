# Public Bundle relationships

The development Compose stack shows the Bundles Catalog and its demonstration. Use `PUBLIC_BUNDLES_CATALOG=true` to enable the read-only catalog independently. The demonstration also requires `NODE_ENV=development` and `PUBLIC_BUNDLES_PROTOTYPE=true`.

Build the Bundle search index with `yarn search:bundles` before serving the catalog listing. Record pages read MySQL directly. See [Meilisearch setup](meilisearch.md) for the development connection and command.

## How provider declarations appear

Provider `contains` arrays list child persistent IDs in display order. A `book` can contain chapters, a `chapter` can contain sections, and a `section` can contain SLC Content.

Use the authorized disposable upload fixture to test provider JSON. This example assumes the fixture already contains a section with the specified persistent ID and a matching tool platform.

```json
{
  "catalog_type": "SLCBundle",
  "persistentID": "urn:fixture:chapter-1",
  "title": "Chapter 1",
  "type": "chapter",
  "platform_name": "Fixture platform",
  "url": "https://example.invalid/chapter-1",
  "natural_language": ["en"],
  "contains": ["urn:fixture:section-1"]
}
```

[BundleRelationshipService.ts](../src/services/BundleRelationshipService.ts) rechecks each saved relationship against the current records. The public route keeps the provider order and shows only valid, resolved links. Shared records can appear under several parents.

[BundleService.ts](../src/services/BundleService.ts) supplies the same relationships to the tree and **Appears in**. A standalone Bundle remains accessible by ID and shows its metadata and original resource link, with relationship sections hidden.

## How navigation works

The [Bundle route](../src/routes/bundleCatalog.ts) renders the first level and serves the next level through `/bundlecatalog/item/:id/contents`. The [tree script](../src/public/js/bundle-contents.js) loads branches on demand and stores expansion and scroll position in browser storage.

[bundleNavigation.ts](../src/services/bundleNavigation.ts) checks each trail step against the current graph. A contextual return link carries the view key. Direct Content visits keep their Content Catalog link and show any real parents.

## Run the integration checks

Use the disposable MySQL and Meilisearch helpers and point Chromium at the running development stack. The public prototype test exercises multipart upload, reverse links, deleted references, and return navigation in an isolated schema.

```sh
DOTENV_CONFIG_PATH=/dev/null LIVE_USAGE_MODE=off MEILISEARCH_HOST=http://127.0.0.1:1 \
BUNDLES_TEST_MYSQL=disposable BUNDLES_TEST_MYSQL_MANAGED=1 BUNDLES_TEST_MEILI=disposable \
TS_NODE_EXPERIMENTAL_RESOLVER=true TS_NODE_TRANSPILE_ONLY=true \
PUBLIC_BUNDLES_BROWSER_WS=ws://127.0.0.1:3001/ \
PUBLIC_BUNDLES_BROWSER_ORIGIN=http://catalog:3000 PUBLIC_BUNDLES_DOCKER_ORIGIN=http://127.0.0.1:3000 \
  node --loader ts-node/esm --test tests/bundle-public-prototype.test.mjs
```

The regular upload route keeps Bundle writes disabled. The test authorizes writes only on its disposable schema. The existing 11 OpenDSA Bundles remain standalone until provider declarations are available.
