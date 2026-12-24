import type { MigrationInterface, QueryRunner } from 'typeorm';

export class BundleUploadValidation1798128000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(
      'ALTER TABLE validation_job ADD submitted_by TEXT NULL, ADD rejected INT NULL, ADD warnings INT NULL',
    );
    await runner.query(
      'ALTER TABLE validation_job_constraint ADD catalog_type VARCHAR(64) NULL, ADD record_number INT NULL',
    );
    await runner.query(
      `CREATE TABLE bundle_content_reconciliation (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        persistentID VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
        available_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        INDEX IDX_bundle_reconcile_available (available_at, id),
        INDEX IDX_bundle_reconcile_content (persistentID)
      ) ENGINE=InnoDB`,
    );
  }

  async down(runner: QueryRunner) {
    await runner.query('DROP TABLE bundle_content_reconciliation');
    await runner.query('ALTER TABLE validation_job_constraint DROP catalog_type, DROP record_number');
    await runner.query('ALTER TABLE validation_job DROP submitted_by, DROP rejected, DROP warnings');
  }
}
