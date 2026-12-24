import { LessThanOrEqual, type DataSource } from 'typeorm';
import { AppDataSource } from '../db/data-source.js';
import { BundleContentReconciliation } from '../db/entities/BundleContentReconciliation.js';
import logger from '../utils/logger.js';
import { BundleRelationshipService } from './BundleRelationshipService.js';

const retryDelay = 60_000;

export class ContentReconciliation {
  constructor(
    private readonly db: DataSource = AppDataSource,
    private readonly relationships = new BundleRelationshipService(db),
  ) {}

  async run(persistentID?: string) {
    const queue = this.db.getRepository(BundleContentReconciliation);
    const pending = await queue.find({
      where: persistentID === undefined ? { available_at: LessThanOrEqual(new Date()) } : { persistentID },
      order: { available_at: 'ASC', id: 'ASC' },
      take: 100,
    });
    let failed = 0;
    for (const entry of pending) {
      try {
        await this.relationships.transaction(async (manager) => {
          const repo = manager.getRepository(BundleContentReconciliation);
          if (!(await repo.existsBy({ id: entry.id }))) return;
          await this.relationships.revalidate(manager, entry.persistentID);
          await repo.delete(entry.id);
        });
      } catch (error) {
        failed++;
        logger.error(`[content-reconciliation:${entry.id}] failed; scheduled for retry`, error);
        await queue.update(entry.id, { available_at: new Date(Date.now() + retryDelay) });
      }
    }
    return failed;
  }
}

export function startContentReconciliation() {
  const reconciliation = new ContentReconciliation();
  let running: Promise<unknown> | undefined;
  const tick = () => {
    running ??= reconciliation
      .run()
      .catch((error) => {
        logger.error('Unable to process pending Content reconciliation', error);
      })
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, 10_000);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
