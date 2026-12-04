import { createDb, type Executor } from '@gitaudience/db';
import { readProjectById } from '@gitaudience/db/projects/read';
import { readStarredLot, readStarredLotPeople, readStarredRunLots } from '@gitaudience/db/sync/read';
import {
  finishStarredLot,
  type ListedStar,
  markPersonGone,
  planStarredPass,
  writeHiddenList,
  writeStarredList,
} from '@gitaudience/db/sync/write';
import {
  buildWorld,
  RecordingJobSink,
  replayOwnRepoPasses,
  type World,
  type WorldPerson,
  worldPeople,
} from '@gitaudience/fixtures';
import { starredRules } from '@gitaudience/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePerfPools, perfPool, report } from './support.js';

/**
 * The syncs on the CI set: the daily pass of the largest "own" repository
 * over 30 simulated days without a change of profile (T12.10), then the
 * quarterly full re-read of the starred lists (T13.10, one transaction per
 * person as the worker writes it), through the write functions of the
 * handlers (fiche 23). The
 * world is the one of the cached base (`perf`, seed 1, the `now` of
 * test/perf/run.sh). They write the base: they run last.
 */

const NOW = new Date('2026-11-17T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS = Number(process.env.PERF_SYNC_DAYS ?? 30);

let worker: pg.Pool;
let superuser: pg.Pool;

beforeAll(() => {
  worker = perfPool('worker');
  superuser = perfPool('superuser');
});
afterAll(closePerfPools);

async function lsn(): Promise<string> {
  const { rows } = await superuser.query<{ lsn: string }>('SELECT pg_current_wal_lsn()::text AS lsn');
  return rows[0]?.lsn ?? '0/0';
}

async function walSince(from: string): Promise<number> {
  const { rows } = await superuser.query<{ bytes: string }>(
    'SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), $1::pg_lsn)::text AS bytes',
    [from],
  );
  return Number(rows[0]?.bytes ?? 0);
}

async function tableStats(table: string) {
  const { rows } = await superuser.query<{
    ins: string;
    upd: string;
    hot: string;
    del: string;
    dead: string;
    live: string;
    bytes: string;
  }>(
    `SELECT n_tup_ins::text AS ins, n_tup_upd::text AS upd, n_tup_hot_upd::text AS hot, n_tup_del::text AS del,
            n_dead_tup::text AS dead, n_live_tup::text AS live, pg_total_relation_size(relid)::text AS bytes
     FROM pg_stat_user_tables WHERE relname = $1`,
    [table],
  );
  const row = rows[0];
  return {
    inserted: Number(row?.ins ?? 0),
    updated: Number(row?.upd ?? 0),
    hot: Number(row?.hot ?? 0),
    deleted: Number(row?.del ?? 0),
    dead: Number(row?.dead ?? 0),
    live: Number(row?.live ?? 0),
    bytes: Number(row?.bytes ?? 0),
  };
}

function delta(after: Awaited<ReturnType<typeof tableStats>>, before: Awaited<ReturnType<typeof tableStats>>) {
  const updated = after.updated - before.updated;
  const hotUpdated = after.hot - before.hot;
  return {
    inserted: after.inserted - before.inserted,
    updated,
    hotUpdated,
    /** The share of the updates that were HOT (heap-only: no new index entry), null without an update. */
    hotShare: updated === 0 ? null : Math.round((hotUpdated / updated) * 1000) / 1000,
    deleted: after.deleted - before.deleted,
    deadAfter: after.dead,
    bytesBefore: before.bytes,
    bytesAfter: after.bytes,
  };
}

/**
 * The tables the syncs write (fiches 11 to 13, model §3), directly or through lifecycle: their updates and the HOT
 * ones among them (`n_tup_hot_upd`), reported for each pass (the HOT updates of the sync, review before the merge
 * of v16).
 */
const SYNC_TABLES = [
  'people',
  'person_facts',
  'person_emails',
  'stars',
  'sync_seen',
  'sync_runs',
  'sync_run_lots',
  'projects',
  'compare_repos',
  'github_repos',
  'starred_reads',
  'audience_stars',
] as const;

type Stats = Awaited<ReturnType<typeof tableStats>>;

/**
 * The statistics of every table of the sync. A backend sends its counters to the cumulative statistics when it goes
 * idle, at most every second, and a backend left idle at the latest 10 s later (`PGSTAT_IDLE_INTERVAL`): the
 * counters of the last writes of the worker pool are read after that delay.
 */
async function syncStats(settle: boolean): Promise<Map<string, Stats>> {
  if (settle) await new Promise((resolve) => setTimeout(resolve, 11_000));
  return new Map(await Promise.all(SYNC_TABLES.map(async (table) => [table, await tableStats(table)] as const)));
}

/**
 * The change of every table of the sync the pass wrote, and always of the tables its test measures (`measured`:
 * `people` and `stars` for T12.10, `audience_stars` and `github_repos` for T13.10), their sizes before and after included, even
 * when the pass changed none of their rows (no growth is a measure too, review before the merge of v16).
 */
function deltas(
  after: Map<string, Stats>,
  before: Map<string, Stats>,
  measured: readonly (typeof SYNC_TABLES)[number][],
): Record<string, ReturnType<typeof delta>> {
  const changed: Record<string, ReturnType<typeof delta>> = {};
  for (const table of SYNC_TABLES) {
    const a = after.get(table);
    const b = before.get(table);
    if (a === undefined || b === undefined) continue;
    const d = delta(a, b);
    if (measured.includes(table) || d.inserted + d.updated + d.deleted > 0) changed[table] = d;
  }
  return changed;
}

const world = () => buildWorld({ scenario: 'perf', seed: 1, now: NOW, stage: 'full' });

describe('T12.10 sync.own_repo on 100,000 stargazers', () => {
  it('T12.10 the pass of the largest "own" repository: duration and WAL of each pass, dead tuples on people after 30 simulated days without a change of profile (reported)', async () => {
    const perf = world();
    const largest = perf.repos.find((repo) => repo.mode === 'own');
    if (largest === undefined) throw new Error('no "own" repository in the world');
    const db = createDb(worker);
    const jobs = new RecordingJobSink();
    const before = await syncStats(false);
    const durations: number[] = [];
    const wal: number[] = [];
    for (let day = 1; day <= DAYS; day += 1) {
      const from = await lsn();
      const start = performance.now();
      await replayOwnRepoPasses(db, perf, largest.key, [new Date(NOW.getTime() + day * DAY_MS + 3_600_000)], jobs);
      durations.push(Math.round(performance.now() - start));
      wal.push(await walSince(from));
    }
    const after = await syncStats(true);
    const { rows } = await superuser.query<{ status: string; n: number }>(
      `
      SELECT status, count(*)::int AS n FROM sync_runs WHERE kind = 'own_repo' AND started_at > $1 GROUP BY status`,
      [NOW],
    );
    report({
      test: 'T12.10',
      kind: 'own_repo',
      repo: largest.fullName,
      days: DAYS,
      firstPassMs: durations[0],
      meanPassMs: Math.round(durations.reduce((sum, ms) => sum + ms, 0) / durations.length),
      meanWalBytes: Math.round(wal.reduce((sum, bytes) => sum + bytes, 0) / wal.length),
      tables: deltas(after, before, ['people', 'stars']),
    });
    expect(rows).toEqual([{ status: 'complete', n: DAYS }]);
  });
});

/**
 * A pass of the starred lists as the worker writes it (`StarredJobs`, model §3): one transaction per person
 * (`writeStarredList`, `writeHiddenList`, `markPersonGone`), then one per lot (`finishStarredLot`). The generator
 * writes its passes by lots of about 500 people (`runStarredPass`, fiche 23): the same rows, not the same
 * transactions, so not the time nor the WAL that T13.10 measures.
 */
async function runStarredPassPerPerson(
  db: Executor,
  jobs: RecordingJobSink,
  world: World,
  options: { projectId: number; at: Date; kind: 'full' },
): Promise<void> {
  const { at, kind, projectId } = options;
  const stored = await readProjectById(db, projectId);
  const projectRank =
    stored === null ? 1 : (world.projects.find((candidate) => candidate.slug === stored.slug)?.rank ?? 1);
  const byLogin = new Map<string, WorldPerson>();
  for (const person of worldPeople(world)) {
    if (person.projectRank === projectRank) byLogin.set(person.login, person);
  }
  const followed = new Map(world.repos.map((repo) => [repo.githubId, repo]));
  const metadata = (githubId: number): Omit<ListedStar, 'starredAt'> => {
    const repo = followed.get(githubId);
    const catalog = world.catalog.byGithubId(githubId);
    if (repo !== undefined) {
      return {
        githubId,
        fullName: repo.fullName,
        description: repo.description,
        topics: repo.topics,
        stargazerCount: repo.mode === 'compare' ? (catalog?.stargazerCount ?? 0) : (repo.stargazerCountApi ?? 0),
      };
    }
    if (catalog === undefined) throw new Error(`a starred list holds ${githubId}, absent from the catalog`);
    return {
      githubId,
      fullName: catalog.fullName,
      description: catalog.description,
      topics: catalog.topics,
      stargazerCount: catalog.stargazerCount,
    };
  };
  const plan = await db.transaction((t) => planStarredPass(t, jobs, { projectId, kind }, at));
  if (plan.status !== 'planned') return;
  for (const row of await readStarredRunLots(db, plan.runId)) {
    const lot = await readStarredLot(db, plan.runId, row.lot);
    if (lot === null) throw new Error(`the lot ${row.lot} of the pass ${plan.runId} was not written`);
    let failed = false;
    let cost = 0;
    for (const target of await readStarredLotPeople(db, lot)) {
      const person = byLogin.get(target.login);
      if (person === undefined) throw new Error(`the person ${target.login} is not in the world`);
      const list = person.starredList;
      if (person.goneAt !== null) {
        cost += 1;
        await db.transaction((t) =>
          markPersonGone(t, jobs, { projectId: lot.projectId, personId: target.personId }, at),
        );
        continue;
      }
      if (list.state === 'pending') {
        failed = true;
        continue;
      }
      cost += Math.max(1, Math.ceil(list.stars.length / starredRules.pageSize));
      const input = { personId: target.personId, runStartedAt: lot.runStartedAt, kind };
      if (list.state === 'hidden') {
        await db.transaction((t) => writeHiddenList(t, input, at));
        continue;
      }
      const stars = list.stars.map((star) => ({ ...metadata(star.repoGithubId), starredAt: star.starredAt }));
      await db.transaction((t) =>
        writeStarredList(
          t,
          {
            ...input,
            stars,
            totalCount: list.state === 'capped' ? null : list.stars.length,
            reachedCap: list.state === 'capped',
            stoppedAtPoint: false,
          },
          at,
        ),
      );
    }
    await db.transaction((t) => finishStarredLot(t, jobs, { runId: plan.runId, lot: row.lot, failed, cost }, at));
  }
}

describe('T13.10 quarterly full re-read of the starred lists', () => {
  it('T13.10 a starred_full pass on the 100,000 people: lines written and growth of audience_stars (reported)', async () => {
    const perf = world();
    const db = createDb(worker);
    const { rows: proj } = await superuser.query<{ id: number }>('SELECT id FROM projects ORDER BY id LIMIT 1');
    const projectId = proj[0]?.id;
    if (projectId === undefined) throw new Error('the CI set has no project');
    const before = await syncStats(false);
    const from = await lsn();
    const start = performance.now();
    // One transaction per person, as the worker writes it (not the lots of the generator).
    await runStarredPassPerPerson(db, new RecordingJobSink(), perf, {
      projectId,
      at: new Date(NOW.getTime() + (DAYS + 2) * DAY_MS),
      kind: 'full',
    });
    const ms = Math.round(performance.now() - start);
    const walBytes = await walSince(from);
    const after = await syncStats(true);
    const { rows } = await superuser.query<{ status: string; expected: number; done: number }>(`
      SELECT status, expected, done FROM sync_runs WHERE kind = 'starred_full' ORDER BY id DESC LIMIT 1`);
    report({
      test: 'T13.10',
      kind: 'starred_full',
      ms,
      walBytes,
      tables: deltas(after, before, ['audience_stars', 'github_repos']),
    });
    expect(rows[0]?.done).toBe(rows[0]?.expected);
  });
});
