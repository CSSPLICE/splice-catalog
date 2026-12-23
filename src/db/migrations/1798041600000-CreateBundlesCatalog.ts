import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateBundlesCatalog1798041600000 implements MigrationInterface {
  name = 'CreateBundlesCatalog1798041600000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE slc_bundle_catalog (
        id INT NOT NULL AUTO_INCREMENT,
        persistentID VARCHAR(256) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
        catalog_type VARCHAR(64) NOT NULL,
        title TEXT NOT NULL,
        platform_name VARCHAR(255) NOT NULL,
        url TEXT NOT NULL,
        license TEXT NULL,
        \`type\` VARCHAR(255) NULL,
        description TEXT NULL,
        author JSON NULL,
        institution JSON NULL,
        keywords JSON NULL,
        features JSON NULL,
        programming_language JSON NULL,
        natural_language JSON NULL,
        PRIMARY KEY (id),
        UNIQUE INDEX UQ_slc_bundle_catalog_persistentID (persistentID),
        CONSTRAINT CHK_slc_bundle_catalog_persistentID_length CHECK (CHAR_LENGTH(persistentID) BETWEEN 1 AND 255)
      ) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4
    `);

    try {
      await queryRunner.query(`
        CREATE TABLE bundle_contents (
          parent_bundle_id INT NOT NULL,
          position INT UNSIGNED NOT NULL,
          target_persistent_id VARCHAR(256) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
          expected_target_catalog VARCHAR(64) NULL,
          resolved_content_id INT NULL,
          resolved_bundle_id INT NULL,
          PRIMARY KEY (parent_bundle_id, position),
          INDEX IDX_bundle_contents_declared_target (target_persistent_id, expected_target_catalog),
          INDEX IDX_bundle_contents_resolved_content (resolved_content_id),
          INDEX IDX_bundle_contents_resolved_bundle (resolved_bundle_id),
          CONSTRAINT CHK_bundle_contents_target_persistent_id_length
            CHECK (CHAR_LENGTH(target_persistent_id) BETWEEN 1 AND 255),
          CONSTRAINT FK_bundle_contents_parent FOREIGN KEY (parent_bundle_id)
            REFERENCES slc_bundle_catalog (id) ON DELETE CASCADE,
          CONSTRAINT FK_bundle_contents_content FOREIGN KEY (resolved_content_id)
            REFERENCES slc_item_catalog (id) ON DELETE CASCADE,
          CONSTRAINT FK_bundle_contents_bundle FOREIGN KEY (resolved_bundle_id)
            REFERENCES slc_bundle_catalog (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4
      `);
    } catch (error) {
      // MySQL DDL commits independently, so undo the first CREATE if the second one fails.
      try {
        await queryRunner.query('DROP TABLE slc_bundle_catalog');
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Bundle migration failed and its first table could not be removed',
        );
      }
      throw error;
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS bundle_contents');
    await queryRunner.query('DROP TABLE IF EXISTS slc_bundle_catalog');
  }
}
