import { BaseEntity, Check, Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity('slc_bundle_catalog')
@Index('UQ_slc_bundle_catalog_persistentID', ['persistentID'], { unique: true })
@Check('CHK_slc_bundle_catalog_persistentID_length', 'CHAR_LENGTH(`persistentID`) BETWEEN 1 AND 255')
export class slc_bundle_catalog extends BaseEntity {
  @PrimaryGeneratedColumn()
  id!: number;

  // One extra character lets the CHECK reject overlong IDs even if MySQL truncates excess trailing spaces.
  @Column({ type: 'varchar', length: 256, charset: 'utf8mb4', collation: 'utf8mb4_0900_bin' })
  persistentID!: string;

  @Column({ type: 'varchar', length: 64 })
  catalog_type!: string;

  @Column('text')
  title!: string;

  @Column({ type: 'varchar', length: 255 })
  platform_name!: string;

  @Column('text')
  url!: string;

  @Column('text', { nullable: true })
  license!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  type!: string | null;

  @Column('text', { nullable: true })
  description!: string | null;

  @Column('json', { nullable: true })
  author!: string[] | null;

  @Column('json', { nullable: true })
  institution!: string[] | null;

  @Column('json', { nullable: true })
  keywords!: string[] | null;

  @Column('json', { nullable: true })
  features!: string[] | null;

  @Column('json', { nullable: true })
  programming_language!: string[] | null;

  @Column('json', { nullable: true })
  natural_language!: string[] | null;
}
