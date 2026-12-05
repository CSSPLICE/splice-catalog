# Production Ontology Data Import

The SPLICE Catalog uses ontology seed data to populate the keyword hierarchy used by the Keywords filter.

After deploying an updated production image, run the ontology importer against the production database when the ontology data needs to be initialized or updated.

## Prerequisite

The production Docker image must include the ontology seed data files. Ensure Dockerfile.prod contains the following line:

    COPY --chown=deploy:deploy --from=builder /app/src/db/seed_data ./dist/db/seed_data

This copies the ontology seed data into the compiled application's dist/db/seed_data directory.

## Run the Production Ontology Importer

From the SPLICE Catalog project directory, execute:

    docker compose --profile production exec prod node /home/deploy/app/dist/utils/import-ontology-data.js

Wait for the importer to finish and verify that it reports successful completion.

## Verify

1. Confirm the importer completes successfully.
2. Open the production SPLICE Portal.
3. Navigate to the catalog.
4. Verify that the Keywords filter and its hierarchy are visible and functioning.

Note: This command runs the importer against the database configured for the production container. Only run it when the production image contains the required seed data and you intend to update the production ontology data.
