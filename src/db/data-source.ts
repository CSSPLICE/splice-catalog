import * as dotenv from 'dotenv';
import { DataSource } from 'typeorm';
import { slc_item_catalog } from './entities/SLCItemCatalog.js';
import { slc_tools_catalog } from './entities/SLCToolsCatalog.js';
import { dataset_catalog } from './entities/DatasetCatalog.js';
import { slc_bundle_catalog } from './entities/SLCBundleCatalog.js';
import { bundle_contents } from './entities/BundleContents.js';
import { BundleContentReconciliation } from './entities/BundleContentReconciliation.js';
import { ContentInsertSubscriber } from './ContentInsertSubscriber.js';
import { OntologyClasses } from './entities/OntologyClass.js';
import { OntologyRelations } from './entities/OntologyRelation.js';
import { OntologyAliases } from './entities/OntologyAlias.js';
import { ItemClassification } from './entities/ItemClassification.js';
import { ValidationResults } from './entities/ValidationResults.js';
import { SearchAlias } from './entities/SearchAlias.js';
import { ValidationJob } from './entities/ValidationJob.js';
import { ValidationJobConstraint } from './entities/ValidationJobConstraint.js';
import { UsageEvent } from './entities/UsageEvent.js';
import { HistoricalUsage } from './entities/HistoricalUsage.js';
import { SearchEvent } from './entities/SearchEvent.js';
import { ProvisionalUsageEvent, LiveUsagePipelineLock } from './entities/ProvisionalUsageEvent.js';
import { UsageEventAudit } from './entities/UsageEventAudit.js';

dotenv.config();

export const AppDataSource: DataSource = new DataSource({
  type: 'mysql',
  host: process.env.DB_HOST || 'db',
  port: Number(process.env.DB_PORT) || 3306,
  username: process.env.DB_USERNAME || 'splice',
  password: process.env.DB_PASSWORD || 'splice',
  database: process.env.DB_DATABASE || 'splice',
  migrations: [
    process.env.NODE_ENV === 'development'
      ? 'src/db/migrations/*.ts'
      : 'dist/db/migrations/*.js',
  ],
  // SQL parameters can contain submitted search terms; keep them out of production logs.
  logging: process.env.NODE_ENV !== 'production' && process.env.ORM_LOGGING === 'true',
  entities: [
    slc_item_catalog,
    slc_tools_catalog,
    dataset_catalog,
    slc_bundle_catalog,
    bundle_contents,
    BundleContentReconciliation,
    OntologyClasses,
    OntologyRelations,
    OntologyAliases,
    ItemClassification,
    ValidationResults,
    SearchAlias,
    ValidationJob,
    ValidationJobConstraint,
    UsageEvent,
    HistoricalUsage,
    SearchEvent,
    ProvisionalUsageEvent,
    LiveUsagePipelineLock,
    UsageEventAudit,
  ],
  synchronize: false,
  subscribers: [ContentInsertSubscriber],
  migrationsRun: false,
});
