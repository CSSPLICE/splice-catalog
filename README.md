# splice-catalog

## Setup

`cp env.example .env`

## Development
In order to get the development environment setup, you'll need to follow these steps:
1. Build and start: `docker compose --profile catalog build`. [Depending on your internet connection, this might take a long time.] [The -V flag is critical if dependencies (like meilisearch) have changed, as it refreshes anonymous Docker volumes.]
2. [If this is a fresh install:] cp env.example .env
3. Install the node packages: `docker compose --profile catalog run catalog yarn install`
4. Start the splice catalog application: `docker compose --profile catalog up -V`
5. In a new terminal, follow the [Meilisearch setup](docs/meilisearch.md) to apply Content search settings and synonyms.
6. To exec into the running container, open a new terminal in the repository and run: `docker compose --profile catalog exec catalog bash` (if you are on windows, you'll need to add winpty)

From inside this container, you can also run yarn commands (migrate, install, add <package>, etc)

6. At this point, the catalog will be running at [http://localhost:3000/](http://localhost:3000/)

## Import Catalog Data

Once the application is running, upload any data files to [http://localhost:3000/upload](http://localhost:3000/upload)

## Import Ontology Data

`docker compose --profile catalog exec yarn import:ontology`

## Interact with database

To access the database from the command line:
```
docker compose --profile catalog exec db bash
mysql -usplice -psplice
use splice;
```

## Development Credentials
If you are working with a local copy of the catalog, the admin credentials are
Username: admin@cssplice.org
Password: Splice-Development-Test!1

## Clear Database

If you end up needing to clear the database and start over, you can run `docker compose --profile catalog down --remove-orphans -v` to remove the volumes. You should accompny this with a `build` and an `up` to reset everything

## Swap Branches

If you are developing the catalog, you should be checking out the staging branch `git checkout staging`

Browse the [project documentation](docs), [Meilisearch developer integration guide](docs/meilisearch-integration-guide.md), and [public Bundle relationship guide](docs/bundle-relationships.md).

See the [catalog export guide](docs/catalog-exports.md) for Bundle downloads and round-trip behavior.

## Production

For Usage Statistics migration checks, tracking acceptance tests, export contracts, and approval-gated historical imports, see [the deployment runbook](docs/usage-statistics-deployment.md). Production startup does not automatically run migrations. Confirm the server workflow with Alex before executing deployment commands.

To update content on the production instance, make sure the repository is updated (via Git) and run:

`docker compose --profile production build`

`docker compose --profile production down`

`docker compose --profile production up -d`

If you are updating static content, you might have to remove the staticvolume with a restart in order to see your changes.

`docker compose --profile production build`

`docker compose --profile production down`

`docker volume rm splice-catalog_staticvolume`

`docker compose --profile production up -d`
