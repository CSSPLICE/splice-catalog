# Testing Guide

This guide provides step-by-step instructions for testing the validation and classification processes within the SPLICE Catalog. This is basically a two-step workflow that contributors use to add content to the catalog:

1. **Using the `/upload` endpoint** – Submit content to the system.
2. **Uploading sample data** – Upload catalog types with provided in sample-data.

---

## 1. Uploading Sample Data

### Endpoint: `/upload`

The `/upload` endpoint is where to submit catalog data for validation and classification. Go to http://localhost:3000/upload/

![Upload page](./images/upload-page.png)

---

## 2. Sample Data

Refer to the [Sample Data](docs/sample-data) section for JSON sample data for:

- **SLCItemCatalog** – Smart Learning Catalog items.
- **SLCToolsCatalog** – Tool-specific catalog items.

![Upload page](./images/upload-sampledata.png)

---

**The steps outlined in steps 3 to 5 — validation, classification, and feedback — are automatically triggered once the data is uploaded.**

---

## 3. Validation Process

Once data is uploaded, the system performs comprehensive checks to ensure integrity and accuracy of data.

1. The system validates metadata fields, ensuring:
   - Presence of required fields.
   - Correct data types and formats.
   - Validity of URLs.
2. If validation errors are found, they will be displayed in the review dashboard.

![validation results](./images/review-dashboard-validation-system.png)

---

## 4. Categorization Process

The process also includes a classifcation process attempts to categorize based on the keywords of contained in the content against the ontology in the catalog.

1. Validated items are matched against the ontology.
2. Keywords and metadata fields are mapped to predefined ontology classes.
3. Items are either classified under relevant categories or marked as "Unclassified" if no match is found.

![Categorization Process](./images/review-dashboard-categorization-results.png)

---

## 5. Reviewing Results

1. Access the review dashboard at [http://localhost:3000/review-dashboard](http://localhost:3000/review-dashboard).
2. Review validation issues and categorized items.

![Review Dashboard](./images/review-dashboard-collasped.png)

## Bulk deletion: isolated checks and deployment prerequisite

The bulk-deletion confirmation and recovery tokens are bounded, expiring, process-local state. Deployment requires one application worker. GitHub main specifies `exec_mode: fork` and `instances: 1`; the feature branch's older `process.yml` is intentionally unchanged. Repository configuration does not verify the running production deployment. Confirm the actual worker count before integration or deployment. Restarting or reloading the worker invalidates outstanding tokens safely; the administrator must obtain a new preview and confirm again. An unavailable recovery token requires targeted search-cleanup guidance, never another database deletion.

The Phase 3 browser checks use real catalog templates and search resolution with in-memory repositories, mocked search transport, and fixture-only mutation endpoints. They do not start the application or connect to its database. With local Chrome and cached Bootstrap assets available, run:

```sh
TS_NODE_EXPERIMENTAL_RESOLVER=true TS_NODE_TRANSPILE_ONLY=true node --loader ts-node/esm --test --test-concurrency=1 tests/catalog-bulk-selection.test.mjs tests/catalog-bulk-delete.test.mjs tests/catalog-search-scope.test.mjs tests/admin-record-routing.test.mjs tests/catalog-individual-delete.test.mjs tests/catalog-individual-edit.test.mjs tests/catalog-delete-modal.test.mjs tests/catalog-edit-page.test.mjs tests/usage-analytics.test.mjs tests/usage-browser.test.mjs
```

The browser fixture writes desktop, mobile, and mobile-confirmation screenshots to `/tmp/splice-phase3`. Final isolated integration testing is a separate approval step after Phase 3; live catalog deletion and index rebuilding are outside these checks.
