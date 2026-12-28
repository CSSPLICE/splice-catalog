# Meilisearch setup

Set `MEILI_MASTER_KEY` in `.env`. The app reads `MEILISEARCH_HOST` and defaults to `http://meilisearch:7700` inside Compose. For an app running on the host against the development container, set `MEILISEARCH_HOST=http://127.0.0.1:7700`.

With the development stack running, apply Content search settings and synonyms.

```sh
docker compose --profile catalog exec catalog yarn search:sync
```

The command submits settings for the Content `catalog` index. It loads synonyms from `src/scripts/search/synonyms.txt` by default. Set `MEILI_SYNONYMS_FILE` to use another file. This command does not backfill MySQL rows.

For the development Bundles Catalog, run `docker compose --profile catalog exec catalog yarn search:bundles` to build its index from MySQL. See the [developer integration guide](meilisearch-integration-guide.md) for settings, synonyms, and recovery.
