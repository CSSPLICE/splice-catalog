import { Entity, PrimaryGeneratedColumn, Column, ManyToOne, JoinColumn, Index, BaseEntity } from 'typeorm';
import type { ValidationJob } from './ValidationJob.js';

import type { CatalogType } from './ValidationJob.js';

export type Severity = 'error' | 'heavy-warning' | 'light-warning' | 'warning' | 'notice';

export function isWarning(severity: Severity) {
  return severity === 'warning' || severity === 'heavy-warning' || severity === 'light-warning';
}

export interface RichConstraint {
  message: string;
  severity: Severity;
}

@Entity('validation_job_constraint')
export class ValidationJobConstraint extends BaseEntity {
  @PrimaryGeneratedColumn()
  id!: number;

  @Index()
  @Column({ type: 'varchar', length: 255 })
  persistentID!: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  catalog_type!: CatalogType | null;

  @Column({ type: 'int', nullable: true })
  record_number!: number | null;

  @Column({ type: 'varchar', length: 255 })
  property!: string;

  @Column({ type: 'json' })
  constraints!: Record<string, RichConstraint>;

  @Column({ type: 'varchar', length: 36 })
  job_id!: string;

  @ManyToOne('ValidationJob', (job: ValidationJob) => job.constraints, {
    onDelete: 'CASCADE',
    nullable: false,
  })
  @JoinColumn({ name: 'job_id' })
  job!: ValidationJob;
}
