import { z } from 'zod';
import { labelTextSchema, peopleWhereSchema } from './people.js';
import { type StarredPlanKind, starredPlanKinds } from './sync.js';

/** pg-boss queue policies (pg-boss 12); a policy cannot change once the queue exists. */
export type QueuePolicy = 'standard' | 'short' | 'singleton' | 'stately' | 'exclusive';

/**
 * Options of a pg-boss queue, set by `gitaudience migrate` (fiche 03). The
 * policy is fixed at creation; migrate sets the other options back on every
 * run.
 */
export interface QueueOptions {
  policy: QueuePolicy;
  /** Total runs of a job, as "3 essais" in fiche 03: the first run and the retries. */
  attempts: number;
  /** Delay before a retry, in seconds; with `retryBackoff`, the first delay of an exponential series. */
  retryDelaySeconds: number;
  retryBackoff: boolean;
  /** How long a job may stay active before it counts as failed. */
  expireInSeconds: number;
  /**
   * The heartbeat a running job must send, in seconds (pg-boss, at least 10):
   * a job whose heartbeat stops is failed and retried. Absent: no heartbeat.
   */
  heartbeatSeconds?: number;
  /** Retention: a finished job is deleted after this many seconds. */
  deleteAfterSeconds: number;
  /**
   * Retention: a waiting job (never taken, or waiting for a retry) is deleted
   * this many seconds after the time it could start (pg-boss `retentionSeconds`).
   */
  retentionSeconds: number;
}

const ONE_DAY_SECONDS = 24 * 60 * 60;

/** Retention of finished jobs: 7 days, 1 day for `github.manifest_exchange` (it carries the manifest code). */
export const DEFAULT_DELETE_AFTER_SECONDS = 7 * ONE_DAY_SECONDS;

/**
 * Retention of waiting jobs: 14 days, the pg-boss default written here (model
 * §8), 1 day for `github.manifest_exchange`. The deletion itself is done by
 * the maintenance pass of the worker.
 */
export const DEFAULT_RETENTION_SECONDS = 14 * ONE_DAY_SECONDS;

/** Values fiche 03 leaves open: the pg-boss defaults, written here so that migrate sets them back. */
const PG_BOSS_DEFAULTS = { retryDelaySeconds: 0, retryBackoff: false, expireInSeconds: 15 * 60 } as const;

const positiveInt = z.number().int().positive();

/**
 * Options every sender of a queue applies (fiche 03): the `singletonKey` and
 * the delay before the job may start. Kept with the queue so that every
 * sender (UnitOfWork, recording sink of the tests and of the fictitious
 * data) uses the same ones.
 */
export interface QueueSendDefaults {
  singletonKey?: string;
  /**
   * The throttling of pg-boss: one job per slot of this many seconds counted
   * from the epoch, whatever its state but `cancelled` (its unique index
   * `job_i4`), for the schedules too.
   */
  singletonSeconds?: number;
  startAfterSeconds?: number;
}

interface QueueDefinition {
  data: z.ZodType<object>;
  options: QueueOptions;
  send?: QueueSendDefaults;
  /**
   * The handler computes again from a snapshot of the state, and a send while
   * a job waits is merged into it (review of step 6, fiche 03): a writer
   * that sent in its transaction must be committed before the handler takes
   * its snapshot. `JobQueue` takes a shared lock of the queue at each send
   * in a transaction (held until its commit); before it calls the handler,
   * the worker waits for the transactions holding it at that moment to end,
   * read in `pg_locks`, never asking for the lock (`jobSendersLockKey`,
   * `waitForJobSenders`).
   */
  afterSenders?: true;
}

/** The actions of `people.bulk` (fiche 03): the requalification (fiche 14) and the actions of the list (fiche 19). */
export const bulkActions = ['requalify', 'label', 'relaunch', 'suspect'] as const;
export type BulkAction = (typeof bulkActions)[number];

/**
 * Registry of the pg-boss queues (v17, fiche 03): data schema and queue
 * options. Job data is validated with its schema when a job is sent and when
 * it is handled. No job data may carry a secret (fiche 03, T03.6), with one
 * allowed exception listed below (`github.manifest_exchange.code`).
 */
export const jobQueues = {
  // Fiche 03: concurrency 1, 3 attempts, no singletonKey. Model §3: the
  // one-time manifest code, valid for one hour (fiche 11), and the
  // `exchange_started_at` of its exchange (#80, #116).
  'github.manifest_exchange': {
    data: z.strictObject({
      github_app_id: positiveInt,
      code: z.string().min(1).max(200),
      exchange_started_at: z.iso.datetime(),
    }),
    options: {
      policy: 'standard',
      attempts: 3,
      ...PG_BOSS_DEFAULTS,
      // Fiche 03 (#85): the attempts are 30 s apart, well within the hour of the code.
      retryDelaySeconds: 30,
      deleteAfterSeconds: ONE_DAY_SECONDS,
      retentionSeconds: ONE_DAY_SECONDS,
    },
  },
  // Fiche 03 and fiche 11 (v17 #116): after installation and daily at 2 h UTC;
  // optional `github_app_id` targets one App, `{}` refreshes all `ready` Apps.
  'github.installation_refresh': {
    data: z.strictObject({ github_app_id: positiveInt.optional() }),
    options: {
      policy: 'standard',
      attempts: 5,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
  },
  // Fiche 03 and model §3 (v17): project repo lookup (`kind: 'project'`) or
  // comparison repo lookup (`kind: 'compare'`). Concurrency 2, 3 attempts.
  'github.repo_lookup': {
    data: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('project'), project_id: positiveInt }),
      z.strictObject({ kind: z.literal('compare'), compare_repo_id: positiveInt }),
    ]),
    options: {
      policy: 'standard',
      attempts: 3,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
  },
  // Fiche 03 and fiche 12 (v17): one job per project (`singletonKey` =
  // `project:<project_id>`, or `plan` for the daily fan-out cron), 5 attempts
  // with exponential delay, heartbeat 60 s, expiration 4 h, policy `stately`.
  'sync.own_repo': {
    data: z.strictObject({
      project_id: positiveInt.optional(),
      quota_waits: z.number().int().min(0).optional(),
    }),
    options: {
      policy: 'stately',
      attempts: 5,
      retryDelaySeconds: 60,
      retryBackoff: true,
      expireInSeconds: 4 * 60 * 60,
      heartbeatSeconds: 60,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
  },
  // Fiche 03 and fiche 13 (v17): plan of a starred-lists pass; optional
  // `project_id` targets one project, omitted fans out over completed projects.
  // `singletonKey` = `starred_plan:<kind>:<project_id|all>`.
  'sync.starred_plan': {
    data: z.strictObject({
      project_id: positiveInt.optional(),
      kind: z.enum(starredPlanKinds),
    }),
    options: {
      policy: 'stately',
      attempts: 3,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
  },
  // Fiche 03 and fiche 13: one lot of 100 people of a starred-lists pass
  // (`singletonKey` = `<run_id>:<lot>`). Concurrency 4, 5 attempts, 4 h expiry.
  'sync.starred_lot': {
    data: z.strictObject({ run_id: positiveInt, lot: z.number().int().min(0) }),
    options: {
      policy: 'stately',
      attempts: 5,
      retryDelaySeconds: 60,
      retryBackoff: true,
      expireInSeconds: 4 * 60 * 60,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
  },
  // Fiche 03 and fiche 14 (v17): calibration draw scoped per project
  // (`singletonKey` = `enrichment.calibration_draw:<project_id>`), policy `stately`.
  'enrichment.calibration_draw': {
    data: z.strictObject({ project_id: positiveInt }),
    options: {
      policy: 'stately',
      attempts: 3,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
    afterSenders: true,
  },
  // Fiche 03 and fiche 25 (v17, #120): trims excess enrichments beyond the 500
  // most recent when a project is in confirmed `free` state with used > 500.
  // Policy `standard`, 3 attempts, `singletonKey` = `trim_excess:<project_id>`.
  'enrichment.trim_excess': {
    data: z.strictObject({
      project_id: positiveInt,
      run_id: positiveInt,
      actor: positiveInt,
    }),
    options: {
      policy: 'standard',
      attempts: 3,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
  },
  // Fiche 03, fiche 14 and fiche 19 (v17): bulk actions scoped by `project_id`,
  // handled by PeopleModule in the worker by slices of 1,000 sorted ids.
  'people.bulk': {
    data: z
      .strictObject({
        project_id: positiveInt,
        run_id: positiveInt,
        action: z.enum(bulkActions),
        person_ids: z.array(positiveInt).min(1).max(10_000).optional(),
        where: peopleWhereSchema.optional(),
        label: labelTextSchema.optional(),
        actor: positiveInt.optional(),
        config_version: positiveInt.optional(),
        profiles_revision: z.number().int().nonnegative().optional(),
      })
      .refine(
        (data) =>
          data.action === 'requalify'
            ? data.where === undefined &&
              data.label === undefined &&
              data.config_version !== undefined &&
              data.profiles_revision !== undefined
            : data.where !== undefined &&
              data.person_ids === undefined &&
              data.config_version === undefined &&
              data.profiles_revision === undefined &&
              (data.action === 'label') === (data.label !== undefined) &&
              (data.action === 'label' || data.actor !== undefined) &&
              // The queue « À revoir » (fiche 15, T15.23) is a target of the relaunch only.
              (data.action === 'relaunch' || (data.where.review === undefined && data.where.population !== 'anyone')),
        'the selection and the parameters of the action',
      ),
    options: {
      policy: 'standard',
      attempts: 3,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
  },
  // Fiche 03 and model §2.6 (#108): global across all projects, daily at 4 h UTC,
  // throttled by `singletonSeconds: 86400`, policy `standard`, 1 attempt.
  'enrichment.purge_dossiers': {
    data: z.strictObject({}),
    options: {
      policy: 'standard',
      attempts: 1,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
    send: { singletonSeconds: 86_400 },
  },
  // Fiche 03 and model §4.6 (v17): recomputes `person_facts.last_compare_starred_at`
  // for a project (`singletonKey` = `compare_star:<project_id>`), policy `stately`.
  'sync.compare_star_recompute': {
    data: z.strictObject({ project_id: positiveInt }),
    options: {
      policy: 'stately',
      attempts: 3,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
    afterSenders: true,
  },
  // Fiche 03 and model §4.6 (v17): recomputes `companies` for a project
  // (`singletonKey` = `companies.recompute:<project_id>`, debounce 30 s), policy `stately`.
  'companies.recompute': {
    data: z.strictObject({ project_id: positiveInt }),
    options: {
      policy: 'stately',
      attempts: 3,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
    send: { startAfterSeconds: 30 },
    afterSenders: true,
  },
  // Fiche 03, model §2.4 and fiche 13: global `REFRESH MATERIALIZED VIEW
  // CONCURRENTLY audience_repo_counts`, policy `stately`, 2 attempts.
  'views.refresh_repo_counts': {
    data: z.strictObject({ hourly: z.boolean().optional() }),
    options: {
      policy: 'stately',
      attempts: 2,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
    send: { singletonKey: 'views.refresh_repo_counts' },
    afterSenders: true,
  },
  // Fiche 03, model §3 and #101 (v17): public organisations read by REST;
  // omitted `project_id` fans out over active projects; per-project
  // `singletonKey` = `people.orgs:<project_id>`.
  'people.orgs': {
    data: z.strictObject({ project_id: positiveInt.optional() }),
    options: {
      policy: 'stately',
      attempts: 3,
      retryDelaySeconds: 60,
      retryBackoff: true,
      expireInSeconds: 60 * 60,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
  },
  // Fiche 03, model §3 and #144: public repositories read by REST, as
  // `people.orgs`; omitted `project_id` fans out over active projects;
  // per-project `singletonKey` = `people.repos:<project_id>`.
  'people.repos': {
    data: z.strictObject({ project_id: positiveInt.optional() }),
    options: {
      policy: 'stately',
      attempts: 3,
      retryDelaySeconds: 60,
      retryBackoff: true,
      expireInSeconds: 60 * 60,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
  },
  // Fiche 03, model §2.2 and #85: sent by `raiseAlert` in the transaction
  // that creates an alert; data carries `alert_id` only. Concurrency 2, 5 attempts.
  'mail.send': {
    data: z.strictObject({ alert_id: positiveInt }),
    options: {
      policy: 'standard',
      attempts: 5,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
  },
  // Fiche 03 and #83: daily at 3 h UTC, global cleanup of expired sessions/codes/invitations.
  'maintenance.purge': {
    data: z.strictObject({}),
    options: {
      policy: 'standard',
      attempts: 1,
      ...PG_BOSS_DEFAULTS,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
  },
  // Fiche 03 and fiche 23: demo mode daily reset, single `singletonKey`, policy `stately`.
  'demo.reset': {
    data: z.strictObject({}),
    options: {
      policy: 'stately',
      attempts: 2,
      ...PG_BOSS_DEFAULTS,
      expireInSeconds: 60 * 60,
      deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
      retentionSeconds: DEFAULT_RETENTION_SECONDS,
    },
    send: { singletonKey: 'demo.reset' },
  },
} as const satisfies Record<string, QueueDefinition>;

export type QueueName = keyof typeof jobQueues;

/** Queues whose `afterSenders` barrier is scoped per `(name, project_id)` in v17 (fiche 03). */
const projectScopedAfterSenders = new Set<string>([
  'companies.recompute',
  'sync.compare_star_recompute',
  'enrichment.calibration_draw',
]);

function readProjectId(data: unknown): number | null {
  if (typeof data !== 'object' || data === null) return null;
  const value = (data as { project_id?: unknown }).project_id;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * The key of the advisory lock that orders the senders of a queue marked
 * `afterSenders` before its handler (fiche 03, v17), or null for a queue that
 * does not need it. Project-scoped queues (`companies.recompute`,
 * `sync.compare_star_recompute`, `enrichment.calibration_draw`) include
 * `:${data.project_id}`; `views.refresh_repo_counts` stays global.
 */
export function jobSendersLockKey(name: string, data?: unknown): string | null {
  // `jobQueues` satisfies Record<string, QueueDefinition> (its declaration): read by a name that may not be a key.
  const queue = Object.hasOwn(jobQueues, name) ? (jobQueues as Record<string, QueueDefinition>)[name] : undefined;
  if (queue?.afterSenders !== true) return null;
  if (projectScopedAfterSenders.has(name)) {
    const projectId = readProjectId(data);
    if (projectId !== null) return `gitaudience.job_senders:${name}:${projectId}`;
  }
  return `gitaudience.job_senders:${name}`;
}

/** Queue name → data schema. */
export const jobDataSchemas: { readonly [Q in QueueName]: (typeof jobQueues)[Q]['data'] } = {
  'github.manifest_exchange': jobQueues['github.manifest_exchange'].data,
  'github.installation_refresh': jobQueues['github.installation_refresh'].data,
  'github.repo_lookup': jobQueues['github.repo_lookup'].data,
  'sync.own_repo': jobQueues['sync.own_repo'].data,
  'sync.starred_plan': jobQueues['sync.starred_plan'].data,
  'sync.starred_lot': jobQueues['sync.starred_lot'].data,
  'enrichment.calibration_draw': jobQueues['enrichment.calibration_draw'].data,
  'enrichment.trim_excess': jobQueues['enrichment.trim_excess'].data,
  'people.bulk': jobQueues['people.bulk'].data,
  'enrichment.purge_dossiers': jobQueues['enrichment.purge_dossiers'].data,
  'sync.compare_star_recompute': jobQueues['sync.compare_star_recompute'].data,
  'companies.recompute': jobQueues['companies.recompute'].data,
  'views.refresh_repo_counts': jobQueues['views.refresh_repo_counts'].data,
  'people.orgs': jobQueues['people.orgs'].data,
  'people.repos': jobQueues['people.repos'].data,
  'maintenance.purge': jobQueues['maintenance.purge'].data,
  'mail.send': jobQueues['mail.send'].data,
  'demo.reset': jobQueues['demo.reset'].data,
};

/** Queue name → queue options (migrate). */
export const jobQueueOptions: { readonly [Q in QueueName]: QueueOptions } = {
  'github.manifest_exchange': jobQueues['github.manifest_exchange'].options,
  'github.installation_refresh': jobQueues['github.installation_refresh'].options,
  'github.repo_lookup': jobQueues['github.repo_lookup'].options,
  'sync.own_repo': jobQueues['sync.own_repo'].options,
  'sync.starred_plan': jobQueues['sync.starred_plan'].options,
  'sync.starred_lot': jobQueues['sync.starred_lot'].options,
  'enrichment.calibration_draw': jobQueues['enrichment.calibration_draw'].options,
  'enrichment.trim_excess': jobQueues['enrichment.trim_excess'].options,
  'people.bulk': jobQueues['people.bulk'].options,
  'enrichment.purge_dossiers': jobQueues['enrichment.purge_dossiers'].options,
  'sync.compare_star_recompute': jobQueues['sync.compare_star_recompute'].options,
  'companies.recompute': jobQueues['companies.recompute'].options,
  'views.refresh_repo_counts': jobQueues['views.refresh_repo_counts'].options,
  'people.orgs': jobQueues['people.orgs'].options,
  'people.repos': jobQueues['people.repos'].options,
  'maintenance.purge': jobQueues['maintenance.purge'].options,
  'mail.send': jobQueues['mail.send'].options,
  'demo.reset': jobQueues['demo.reset'].options,
};

/** The `singletonKey` of `sync.starred_lot` (fiche 03: `run:lot`). */
export function starredLotSingletonKey(runId: number, lot: number): string {
  return `${runId}:${lot}`;
}

/** `singletonKey` of `enrichment.trim_excess` (fiche 03 & 25). */
export function trimExcessSingletonKey(projectId: number): string {
  return `trim_excess:${projectId}`;
}

/** `singletonKey` of `sync.own_repo` (fiche 03: `project:<project_id>` or `plan` for fan-out). */
export function projectOwnRepoSingletonKey(projectId?: number): string {
  return projectId === undefined ? 'plan' : `project:${projectId}`;
}

/** `singletonKey` of `sync.starred_plan` (fiche 03: `starred_plan:<kind>:<project_id|all>`). */
export function projectStarredPlanSingletonKey(kind: StarredPlanKind, projectId?: number): string {
  return projectId === undefined ? `starred_plan:${kind}:all` : `starred_plan:${kind}:${projectId}`;
}

/** `singletonKey` of `sync.compare_star_recompute` (fiche 03). */
export function projectCompareStarSingletonKey(projectId: number): string {
  return `compare_star:${projectId}`;
}

/** `singletonKey` of `people.orgs` (fiche 03: `people.orgs:<project_id>` or `people.orgs:all` for fan-out). */
export function projectOrgsSingletonKey(projectId?: number): string {
  return projectId === undefined ? 'people.orgs:all' : `people.orgs:${projectId}`;
}

/** `singletonKey` of `people.repos` (fiche 03, #144: `people.repos:<project_id>` or `people.repos:all` for fan-out). */
export function projectReposSingletonKey(projectId?: number): string {
  return projectId === undefined ? 'people.repos:all' : `people.repos:${projectId}`;
}

/** `singletonKey` of `enrichment.calibration_draw` (fiche 03). */
export function projectCalibrationDrawSingletonKey(projectId: number): string {
  return `enrichment.calibration_draw:${projectId}`;
}

/** `singletonKey` of `companies.recompute` (fiche 03). */
export function projectCompaniesRecomputeSingletonKey(projectId: number): string {
  return `companies.recompute:${projectId}`;
}

/** Send defaults of a queue (none for an unknown queue, such as the test queues). */
export function queueSendDefaults(name: string): QueueSendDefaults {
  // Widened to a record to look up any name; every entry satisfies QueueDefinition (see above).
  const definition: QueueDefinition | undefined = (jobQueues as Record<string, QueueDefinition>)[name];
  return definition?.send ?? {};
}

/**
 * The send options of a job: the defaults of its queue, and the
 * `singletonKey` derived from the data (fiche 03, v17). Applied by every
 * sender (UnitOfWork, recording sinks); options given by the caller win.
 */
export function queueSendOptions(name: string, data: unknown): QueueSendDefaults {
  const defaults = queueSendDefaults(name);
  switch (name) {
    case 'sync.own_repo': {
      const parsed = jobDataSchemas['sync.own_repo'].safeParse(data);
      return parsed.success
        ? { ...defaults, singletonKey: projectOwnRepoSingletonKey(parsed.data.project_id) }
        : defaults;
    }
    case 'sync.starred_plan': {
      const parsed = jobDataSchemas['sync.starred_plan'].safeParse(data);
      return parsed.success
        ? { ...defaults, singletonKey: projectStarredPlanSingletonKey(parsed.data.kind, parsed.data.project_id) }
        : defaults;
    }
    case 'sync.starred_lot': {
      const parsed = jobDataSchemas['sync.starred_lot'].safeParse(data);
      return parsed.success
        ? { ...defaults, singletonKey: starredLotSingletonKey(parsed.data.run_id, parsed.data.lot) }
        : defaults;
    }
    case 'sync.compare_star_recompute': {
      const parsed = jobDataSchemas['sync.compare_star_recompute'].safeParse(data);
      return parsed.success
        ? { ...defaults, singletonKey: projectCompareStarSingletonKey(parsed.data.project_id) }
        : defaults;
    }
    case 'people.orgs': {
      const parsed = jobDataSchemas['people.orgs'].safeParse(data);
      return parsed.success ? { ...defaults, singletonKey: projectOrgsSingletonKey(parsed.data.project_id) } : defaults;
    }
    case 'people.repos': {
      const parsed = jobDataSchemas['people.repos'].safeParse(data);
      return parsed.success
        ? { ...defaults, singletonKey: projectReposSingletonKey(parsed.data.project_id) }
        : defaults;
    }
    case 'enrichment.calibration_draw': {
      const parsed = jobDataSchemas['enrichment.calibration_draw'].safeParse(data);
      return parsed.success
        ? { ...defaults, singletonKey: projectCalibrationDrawSingletonKey(parsed.data.project_id) }
        : defaults;
    }
    case 'enrichment.trim_excess': {
      const parsed = jobDataSchemas['enrichment.trim_excess'].safeParse(data);
      return parsed.success ? { ...defaults, singletonKey: trimExcessSingletonKey(parsed.data.project_id) } : defaults;
    }
    case 'companies.recompute': {
      const parsed = jobDataSchemas['companies.recompute'].safeParse(data);
      return parsed.success
        ? { ...defaults, singletonKey: projectCompaniesRecomputeSingletonKey(parsed.data.project_id) }
        : defaults;
    }
    default:
      return defaults;
  }
}

export type JobData<Q extends QueueName> = z.infer<(typeof jobDataSchemas)[Q]>;

/**
 * Where the functions of packages/db send the jobs derived from a write
 * (model §2.6, P10, D17): the UnitOfWork sends them in its transaction
 * (option `db` of pg-boss `send`); the tests and the fictitious data
 * generator record them. The sink applies the send defaults of the queue.
 */
export interface JobSink {
  send<Q extends QueueName>(name: Q, data: z.input<(typeof jobDataSchemas)[Q]>): Promise<unknown>;
}

/** The single field allowed to look like a secret (fiche 03, T03.6). */
export const secretFieldAllowList: readonly string[] = ['github.manifest_exchange.code'];

const secretLikeName = /(code|token|key|secret|passw|credential|private|cookie|session|auth)/i;

/**
 * Lists the fields of a job data schema whose name is, or looks like, a
 * secret. Paths are `queue.field.subfield`; array items add no segment.
 */
export function secretLikeFields(queue: string, schema: z.ZodType): string[] {
  const found: string[] = [];
  const visit = (node: unknown, path: string): void => {
    if (node === null || typeof node !== 'object') return;
    const record = node as Record<string, unknown>; // JSON Schema node: a plain object
    const properties = record.properties;
    if (properties !== null && typeof properties === 'object') {
      for (const [name, child] of Object.entries(properties)) {
        const childPath = `${path}.${name}`;
        if (secretLikeName.test(name)) found.push(childPath);
        visit(child, childPath);
      }
    }
    for (const key of ['items', 'additionalProperties', 'anyOf', 'oneOf', 'allOf', 'prefixItems']) {
      const child = record[key];
      if (Array.isArray(child)) for (const item of child) visit(item, path);
      else visit(child, path);
    }
  };
  visit(z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' }), queue);
  return found;
}
