import { BaseEntity, Check, Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import type { slc_bundle_catalog } from './SLCBundleCatalog.js';
import type { slc_item_catalog } from './SLCItemCatalog.js';

@Entity('bundle_contents')
@Check('CHK_bundle_contents_target_persistent_id_length', 'CHAR_LENGTH(`target_persistent_id`) BETWEEN 1 AND 255')
@Index('IDX_bundle_contents_declared_target', ['target_persistent_id', 'expected_target_catalog'])
@Index('IDX_bundle_contents_resolved_content', ['resolved_content_id'])
@Index('IDX_bundle_contents_resolved_bundle', ['resolved_bundle_id'])
export class bundle_contents extends BaseEntity {
  @PrimaryColumn('int')
  parent_bundle_id!: number;

  @PrimaryColumn('int', { unsigned: true })
  position!: number;

  @Column({ type: 'varchar', length: 256, charset: 'utf8mb4', collation: 'utf8mb4_0900_bin' })
  target_persistent_id!: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  expected_target_catalog!: string | null;

  @Column('int', { nullable: true })
  resolved_content_id!: number | null;

  @Column('int', { nullable: true })
  resolved_bundle_id!: number | null;

  @ManyToOne('slc_bundle_catalog', { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'parent_bundle_id', foreignKeyConstraintName: 'FK_bundle_contents_parent' })
  parent!: slc_bundle_catalog;

  @ManyToOne('slc_item_catalog', { nullable: true, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'resolved_content_id',
    referencedColumnName: 'id',
    foreignKeyConstraintName: 'FK_bundle_contents_content',
  })
  resolvedContent!: slc_item_catalog | null;

  @ManyToOne('slc_bundle_catalog', { nullable: true, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'resolved_bundle_id', foreignKeyConstraintName: 'FK_bundle_contents_bundle' })
  resolvedBundle!: slc_bundle_catalog | null;
}
