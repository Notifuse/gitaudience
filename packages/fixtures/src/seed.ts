import type { Executor } from '@gitaudience/db';
import { recomputeCompanies } from '@gitaudience/db/companies/write';
import { readSeedGuard, type SeedGuardState } from '@gitaudience/db/fixtures/read';
import {
  analyzeFixtureData,
  deleteAllData,
  liftStatementTimeout,
  lockForSeed,
  setFixtureMarker,
} from '@gitaudience/db/fixtures/write';
import { readAllProjectIds } from '@gitaudience/db/projects/read';
import { refreshRepoCounts } from '@gitaudience/db/reports/write';
import type { FixtureMarker, FixtureScenario, FixtureStage } from '@gitaudience/shared';
import { checkInvariants } from './invariants.js';
import { type FakeGithubScenarioFile, githubView } from './views/github.js';
import { buildWorld } from './world/build.js';
import type { World } from './world/types.js';
import { type RecordedJob, RecordingJobSink } from './writer/jobs.js';
import { lastStep, runWriter, type WriterStep, writerSteps } from './writer/writer.js';

export interface SeedOptions {
  scenario: FixtureScenario;
  seed: number;
  now: Date;
  stage: FixtureStage;
  /** `--reset`: delete the data of a marked base, then generate again. */
  reset: boolean;
  /** `--check`: run `checkInvariants` for `perf` too (always for `dev` and `demo`). */
  check?: boolean;
  /** Size of the world (the scenario's by default). */
  people?: number;
}

export interface DemoResetOptions {
  seed: number;
  now: Date;
  /** Size of the demo sample (`demo.sample` = 5,000 by default). */
  people?: number;
  /** Optional hook executed inside the single transaction right before COMMIT (for testing T23.11). */
  beforeCommit?: (tx: Executor) => Promise<void>;
}

export type SeedRefusal = 'real_instance' | 'marked_without_reset' | 'github_app' | 'not_demo';

/** `seed` refuses to write: nothing was written. Terminal messages, without email nor secret. */
export class SeedRefusedError extends Error {
  readonly reason: SeedRefusal;

  constructor(reason: SeedRefusal, detail: string) {
    super(`gitaudience seed: ${detail} Nothing was written.`);
    this.name = 'SeedRefusedError';
    this.reason = reason;
  }
}

export type GuardDecision = { action: 'write' } | { action: 'reset' } | { action: 'refuse'; reason: SeedRefusal };

/**
 * The guard (fiche 23): a marked base is regenerated with `--reset` only,
 * and never when a real GitHub App was installed on it; an empty base is
 * written; a base neither empty nor marked (a real instance) is refused,
 * even with `--reset`.
 */
export function guardDecision(state: SeedGuardState, reset: boolean): GuardDecision {
  if (state.fixture !== null) {
    if (state.githubApp) return { action: 'refuse', reason: 'github_app' };
    return reset ? { action: 'reset' } : { action: 'refuse', reason: 'marked_without_reset' };
  }
  if (state.nonEmptyTables.length > 0 || state.githubApp) return { action: 'refuse', reason: 'real_instance' };
  return { action: 'write' };
}

/** Guard for `demo.reset` (fiche 23, model §8 bis): empty base or marked `demo` without `github_apps` only. */
export function demoGuardDecision(state: SeedGuardState): GuardDecision {
  if (state.githubApp) return { action: 'refuse', reason: 'github_app' };
  if (state.fixture !== null) {
    return state.fixture.scenario === 'demo' ? { action: 'reset' } : { action: 'refuse', reason: 'not_demo' };
  }
  if (state.nonEmptyTables.length > 0) return { action: 'refuse', reason: 'real_instance' };
  return { action: 'write' };
}

const refusalMessages: Record<SeedRefusal, string> = {
  real_instance:
    'the database is neither empty nor marked as fictitious data: it looks like a real instance, refused even with --reset.',
  marked_without_reset: 'the database already holds fictitious data: pass --reset to delete and generate them again.',
  github_app: 'a GitHub App was installed on this fictitious database: refused, even with --reset.',
  not_demo: 'demo.reset refuses to overwrite a database marked with a scenario other than demo.',
};

export interface SeedResult {
  world: World;
  marker: FixtureMarker;
  /** The data of the base were deleted first (`--reset`). */
  reset: boolean;
  /** The parts of the writer that ran. */
  steps: string[];
  /** The jobs the write functions sent (recorded, never in pg-boss). */
  jobs: RecordedJob[];
  invariantsChecked: boolean;
}

export function fixtureMarker(world: World): FixtureMarker {
  return {
    scenario: world.meta.scenario,
    seed: world.meta.seed,
    now: world.meta.now.toISOString(),
    stage: world.meta.stage,
    generator_version: world.meta.generatorVersion,
    ...(world.meta.sample === null ? {} : { sample: world.meta.sample }),
  };
}

/**
 * `gitaudience seed --to db` (fiche 23): guard, world, deletion (of a marked
 * base with `--reset`, or of what an empty base holds), writer,
 * `checkInvariants`, then the marker, set last (step 9):
 * an interrupted seed leaves a base neither empty nor marked, repaired by
 * `make db-reset`.
 */
export async function runSeed(
  db: Executor,
  options: SeedOptions,
  steps: readonly WriterStep[] = writerSteps,
): Promise<SeedResult> {
  const world = buildWorld({
    scenario: options.scenario,
    seed: options.seed,
    now: options.now,
    stage: options.stage,
    people: options.people,
  });
  const decision = await db.transaction(async (tx) => {
    await lockForSeed(tx);
    const found = guardDecision(await readSeedGuard(tx), options.reset);
    if (found.action !== 'refuse') await deleteAllData(tx);
    return found;
  });
  if (decision.action === 'refuse') throw new SeedRefusedError(decision.reason, refusalMessages[decision.reason]);

  const jobs = new RecordingJobSink();
  const ran = await runWriter({ db, world, jobs }, steps);
  // Step 9, whatever the stage (fiche 23): the full recomputation of the companies per project.
  for (const projectId of await readAllProjectIds(db)) {
    await db.transaction((tx) => recomputeCompanies(tx, projectId, world.meta.now));
  }
  const invariantsChecked = options.scenario !== 'perf' || options.check === true;
  if (invariantsChecked)
    await checkInvariants(db, {
      kind: 'generated',
      world,
      throughStep: Math.max(
        0,
        ...steps.filter((step) => step.step <= lastStep(world.meta.stage)).map((step) => step.step),
      ),
    });
  // Step 9, after the validation (fiche 23): the view of the repository counts (fiche 13, `reports` write).
  await db.transaction((tx) => refreshRepoCounts(tx, world.meta.now));

  await analyzeFixtureData(db);
  const marker = fixtureMarker(world);
  await db.transaction((tx) => setFixtureMarker(tx, marker, world.meta.now));
  return { world, marker, reset: decision.action === 'reset', steps: ran, jobs: jobs.sent, invariantsChecked };
}

/**
 * `demo.reset` (fiche 23, T23.11, T23.16, T23.17): regenerates the `demo`
 * database in ONE single transaction — guard, deletion (without blocking
 * readers of `audience_repo_counts`), writer, companies recomputation,
 * `checkInvariants`, and `instance_settings.fixture` marker — so concurrent
 * visitors keep seeing the previous demo until `COMMIT` and any failure
 * leaves the previous demo intact. Right after `COMMIT`, refreshes
 * `audience_repo_counts` concurrently (`REFRESH MATERIALIZED VIEW CONCURRENTLY`).
 */
export async function runDemoReset(
  db: Executor,
  options: DemoResetOptions,
  steps: readonly WriterStep[] = writerSteps,
): Promise<SeedResult> {
  const world = buildWorld({
    scenario: 'demo',
    seed: options.seed,
    now: options.now,
    stage: 'full',
    people: options.people,
  });
  const marker = fixtureMarker(world);
  const jobs = new RecordingJobSink();

  const { reset, ran } = await db.transaction(async (tx) => {
    await liftStatementTimeout(tx);
    await lockForSeed(tx);
    const decision = demoGuardDecision(await readSeedGuard(tx));
    if (decision.action === 'refuse') throw new SeedRefusedError(decision.reason, refusalMessages[decision.reason]);

    await deleteAllData(tx, { skipMatviewRefresh: true });
    const inlineTx = <T>(fn: (executor: Executor) => Promise<T>) => fn(tx);
    const executed = await runWriter({ db: tx, tx: inlineTx, world, jobs }, steps);
    for (const projectId of await readAllProjectIds(tx)) {
      await recomputeCompanies(tx, projectId, world.meta.now);
    }
    await checkInvariants(tx, {
      kind: 'generated',
      world,
      deferRepoCountsRefresh: true,
      throughStep: Math.max(
        0,
        ...steps.filter((step) => step.step <= lastStep(world.meta.stage)).map((step) => step.step),
      ),
    });
    await setFixtureMarker(tx, marker, world.meta.now);
    if (options.beforeCommit !== undefined) await options.beforeCommit(tx);
    return { reset: decision.action === 'reset', ran: executed };
  });

  // Immediately after COMMIT: concurrent refresh keeps demo readers unblocked.
  await db.transaction((tx) => refreshRepoCounts(tx, world.meta.now));
  await analyzeFixtureData(db);
  return { world, marker, reset, steps: ran, jobs: jobs.sent, invariantsChecked: true };
}

/** `gitaudience seed --to fake-github` (fiche 23): the state of the fake GitHub, nothing written to a database. */
export function fakeGithubScenario(options: Omit<SeedOptions, 'reset' | 'check'>): FakeGithubScenarioFile {
  const world = buildWorld({
    scenario: options.scenario,
    seed: options.seed,
    now: options.now,
    stage: options.stage,
    people: options.people,
  });
  return { world: githubView(world) };
}
