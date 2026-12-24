import type { Request, Response } from 'express';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import logger from '../utils/logger.js';
import { AppDataSource } from '../db/data-source.js';
import { ValidationJob } from '../db/entities/ValidationJob.js';
import { isWarning, ValidationJobConstraint, type RichConstraint } from '../db/entities/ValidationJobConstraint.js';
import { roles } from '../middleware/middleware.js';
import { uploadActor } from '../middleware/uploadAccess.js';
import { CatalogUpload, catalogOf } from '../services/CatalogUpload.js';
import type { BundleActor } from '../services/BundleService.js';

type ReviewFinding = Pick<
  ValidationJobConstraint,
  'catalog_type' | 'record_number' | 'persistentID' | 'property' | 'constraints'
>;
type JobState = {
  job: ValidationJob;
  errors: ReviewFinding[];
  emitter: EventEmitter;
};

function reviewSummary(job: ValidationJob) {
  return {
    status: job.status,
    total: job.total,
    processed: job.processed,
    saved: job.saved,
    updated: job.updated,
    rejected: job.rejected,
    warnings: job.warnings,
  };
}

function canView(actor: BundleActor, job: ValidationJob) {
  return actor.roles.includes(roles.admin) || job.submitted_by === actor.subject;
}

function findReviewActor(req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  const actor = uploadActor(req);
  if (!actor) res.status(req.oidc?.isAuthenticated() ? 403 : 401).send('Contributor or administrator access required.');
  return actor;
}

export class ReviewController {
  private readonly jobs = new Map<string, JobState>();
  private readonly upload: CatalogUpload;

  constructor(
    private readonly db: DataSource = AppDataSource,
    bundleWrites = false,
  ) {
    this.upload = new CatalogUpload(db, bundleWrites);
  }

  startJob = (records: unknown[], actor: BundleActor): string => {
    if (!actor.subject.trim() || !actor.roles.some((role) => role === roles.contributor || role === roles.admin)) {
      throw new Error('An authorized upload actor is required.');
    }
    const uuid = randomUUID();
    const types = new Set(records.map(catalogOf).filter((type) => type !== null));
    const job = this.db.getRepository(ValidationJob).create({
      id: uuid,
      submitted_at: new Date(),
      submitted_by: actor.subject,
      catalog_type: types.size > 1 ? 'mixed' : ([...types][0] ?? null),
      total: records.length,
      saved: 0,
      updated: 0,
      processed: 0,
      rejected: 0,
      warnings: 0,
      status: 'processing',
    });
    const state: JobState = { job, errors: [], emitter: new EventEmitter() };
    state.emitter.setMaxListeners(0);
    this.jobs.set(uuid, state);
    void this.runJob(state, records, { subject: actor.subject, roles: [...actor.roles] });
    return uuid;
  };

  private async runJob({ job, errors, emitter }: JobState, records: unknown[], actor: BundleActor) {
    try {
      await this.db.getRepository(ValidationJob).insert(job);
      await this.upload.process(records, actor, (record, findings, outcome) => {
        if (outcome) {
          job.processed++;
          if (outcome === 'rejected') job.rejected = (job.rejected ?? 0) + 1;
          else job[outcome]++;
        }
        const newErrors = findings.map(
          ({ property, code, severity, message }): ReviewFinding => ({
            catalog_type: record.catalog,
            record_number: record.number,
            persistentID: record.persistentID ?? 'missing id',
            property,
            constraints: { [code]: { severity, message } satisfies RichConstraint },
          }),
        );
        job.warnings = (job.warnings ?? 0) + findings.filter(({ severity }) => isWarning(severity)).length;
        errors.push(...newErrors);
        emitter.emit('update', { ...reviewSummary(job), newErrors });
      });

      job.status = 'complete';
    } catch (error) {
      job.status = 'failed';
      logger.error(`[review:${job.id}] failed:`, error);
    } finally {
      try {
        const constraints = this.db.getRepository(ValidationJobConstraint);
        job.constraints = errors.map((error) => constraints.create({ ...error, job_id: job.id }));
        await this.db.getRepository(ValidationJob).save(job);
      } catch (error) {
        job.status = 'failed';
        logger.error(`[review:${job.id}] failed to persist job findings:`, error);
        try {
          await this.db.getRepository(ValidationJob).update(job.id, reviewSummary(job));
        } catch (updateError) {
          logger.error(`[review:${job.id}] failed to persist job status:`, updateError);
        }
      } finally {
        emitter.emit('terminal', reviewSummary(job));
        this.jobs.delete(job.id);
      }
    }
  }

  private findPersisted(uuid: string) {
    return this.db
      .getRepository(ValidationJob)
      .createQueryBuilder('job')
      .addSelect('job.submitted_by')
      .leftJoinAndSelect('job.constraints', 'finding')
      .where('job.id = :uuid', { uuid })
      .orderBy('finding.id', 'ASC')
      .getOne();
  }

  getReview = async (req: Request, res: Response) => {
    const actor = findReviewActor(req, res);
    if (!actor) return;
    const { uuid } = req.params;
    try {
      const state = this.jobs.get(uuid);
      const job = state?.job ?? (await this.findPersisted(uuid));
      if (!job || !canView(actor, job)) return res.status(404).send('Validation job not found.');
      return res.render('pages/review', {
        title: 'Review Dashboard',
        uuid: job.id,
        ...reviewSummary(job),
        errors: state?.errors ?? job.constraints ?? [],
        live: Boolean(state),
      });
    } catch (error) {
      logger.error('Unable to read validation job', error);
      return res.status(500).send('Unable to read validation job.');
    }
  };

  streamReview = async (req: Request, res: Response) => {
    const actor = findReviewActor(req, res);
    if (!actor) return;
    const { uuid } = req.params;
    const state = this.jobs.get(uuid);
    let job: ValidationJob | null;
    try {
      job = state?.job ?? (await this.findPersisted(uuid));
    } catch (error) {
      logger.error('Unable to read validation job stream', error);
      return res.status(500).send('Unable to read validation job.');
    }
    if (!job || !canView(actor, job)) return res.status(404).send('Validation job not found.');

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const snapshot = {
      ...reviewSummary(job),
      errors: (state?.errors ?? job.constraints ?? []).map(
        ({ catalog_type, record_number, persistentID, property, constraints }) => ({
          catalog_type,
          record_number,
          persistentID,
          property,
          constraints,
        }),
      ),
    };
    send('snapshot', snapshot);
    if (!state) {
      send('terminal', reviewSummary(job));
      return res.end();
    }

    const onUpdate = (payload: unknown) => send('update', payload);
    const onTerminal = (payload: unknown) => {
      send('terminal', payload);
      cleanup();
      res.end();
    };
    const cleanup = () => {
      state.emitter.off('update', onUpdate);
      state.emitter.off('terminal', onTerminal);
      res.off('close', cleanup);
    };

    state.emitter.on('update', onUpdate);
    state.emitter.on('terminal', onTerminal);
    res.on('close', cleanup);
  };
}

// Live writes stay disabled pending maintainer confirmation of the provisional catalog contract.
export const reviewController = new ReviewController();
