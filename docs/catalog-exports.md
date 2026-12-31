# Catalog JSON exports

The Bundles Catalog downloads `bundles-catalog.json`. Use **Download Bundle** on a real record, or **Download results** after filtering. Administrators can select individual rows, the current page, or all matches across pages.

## Reuse the export path

[BundleExport.ts](../src/services/BundleExport.ts) uses the same metadata fields as the upload validator. It batches MySQL reads and emits records in search order. [catalogExport.ts](../src/utils/catalogExport.ts) stages the JSON attachment and sets `X-Export-Count`.

Call `sendCatalogExport` with a function that writes complete records. The helper removes the temporary file after delivery or failure. A validation or indexing failure before delivery returns an error response.

```ts
await sendCatalogExport(res, 'bundles-catalog.json', (write) =>
  db.transaction('REPEATABLE READ', async (manager) => {
    for await (const record of exportBundleRecords(manager, ids)) await write(record);
  }),
);
```

`GET /bundlecatalog/download` uses the active filters. The existing download path also accepts an administrator's `POST` with `{"ids":[12,42]}`. Every ID must still match the submitted filters. An individual download reads directly from MySQL.

## Provider data and round trips

The attachment uses the provider `SLCBundle` schema. It preserves exact persistent IDs, stored metadata, optional `null` and empty list values, and ordered `contains` declarations, including unresolved references. It exports only the requested records.

The membership table records declarations as rows. A record with zero rows exports without `contains`. MySQL cannot recover whether those zero rows came from omitted `contains` or an explicitly empty array.

On upload, `contains: []` explicitly clears existing membership. Omission preserves it during an update. When importing an export into an existing record that should have no members, supply `contains: []` to clear it.

## Matching exports above 1,000 records

Rebuild the Bundle index after installing this version. The rebuild adds a verification fingerprint to each indexed document and configures a 5,001-hit window. The extra hit detects overflow without treating a capped count as complete.

```sh
docker compose --profile catalog exec catalog yarn search:bundles
```

[BundleSearch.ts](../src/services/BundleSearch.ts) pages through Meilisearch in batches of 250. It uses the same text query, ranking, ontology terms, filters, and explicit sort as the list. It checks counts and duplicate IDs across batches.

The export checks index coverage and fingerprints against a repeatable-read MySQL snapshot. That check includes records outside the results, since stale metadata could hide matches. It rejects a changed index task or incomplete search.

Matching downloads and select-all support up to 5,000 results across a catalog of at most 10,000 indexed records. Downloads allow up to 20,000 membership declarations and 32 MiB of JSON.

Search failures return HTTP 503. Requests above a documented limit return HTTP 422. A stale selection returns HTTP 409. An individual download remains available during a Meilisearch outage.

## Example and tests

This example contains an unresolved declaration. Exporting the chapter preserves that exact persistent ID. Importing the chapter through the authorized workflow allows validation to report the missing target.

```json
[
  {
    "catalog_type": "SLCBundle",
    "persistentID": "urn:fixture:chapter-1",
    "title": "Chapter 1",
    "platform_name": "Fixture platform",
    "url": "https://example.invalid/chapter-1",
    "type": "chapter",
    "license": null,
    "description": null,
    "author": null,
    "institution": null,
    "keywords": [],
    "features": null,
    "programming_language": null,
    "natural_language": ["en"],
    "contains": ["urn:fixture:section-1", "urn:fixture:missing-section"]
  }
]
```

[bundle-export-mysql.test.mjs](../tests/bundle-export-mysql.test.mjs) exercises real services, authorized import, and the 5,000-record boundary. Use the disposable MySQL and Meilisearch settings from [the public Bundle guide](bundle-relationships.md).
