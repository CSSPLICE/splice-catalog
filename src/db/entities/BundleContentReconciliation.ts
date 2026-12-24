import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity('bundle_content_reconciliation')
@Index('IDX_bundle_reconcile_available', ['available_at', 'id'])
@Index('IDX_bundle_reconcile_content', ['persistentID'])
export class BundleContentReconciliation {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 255, charset: 'utf8mb4', collation: 'utf8mb4_0900_bin' })
  persistentID!: string;

  @Column({ type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  available_at!: Date;
}
