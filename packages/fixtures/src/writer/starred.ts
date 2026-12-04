import type { Executor } from '@gitaudience/db';
import { readAllProjectIds, readProjectById, requireDefaultProjectId } from '@gitaudience/db/projects/read';
import { readStarredLot, readStarredLotPeople, readStarredRunLots } from '@gitaudience/db/sync/read';
import {
  finishStarredLot,
  type ListedStar,
  markPersonGone,
  planStarredPass,
  type StarredListWrite,
  writeStarredLists,
} from '@gitaudience/db/sync/write';
import { starredRules } from '@gitaudience/shared';
import { worldPeople } from '../world/build.js';
import type { World, WorldPerson } from '../world/types.js';
import type { RecordingJobSink } from './jobs.js';
import { type RunTx, runTx, type WriterStep } from './step.js';

const DAY1_SHARE = 0.4;
/** Lots of a pass whose lists are written at once (`starredRules.lotSize` people each, about 500 people). */
const LOTS_PER_WRITE = 5;

function repoMetadata(world: World): (githubId: number) => Omit<ListedStar, 'starredAt'> {
  const followed = new Map(world.repos.map((repo) => [repo.githubId, repo]));
  return (githubId) => {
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
}

const indexCache = new WeakMap<World, Map<string, number>>();
function personByLogin(world: World, projectRank: number, login: string): WorldPerson | undefined {
  let found = indexCache.get(world);
  if (found === undefined) {
    found = new Map();
    for (const person of worldPeople(world)) found.set(`${person.projectRank}:${person.login}`, person.index);
    indexCache.set(world, found);
  }
  const index = found.get(`${projectRank}:${login}`);
  return index === undefined ? undefined : world.person(index);
}

export async function runStarredPass(
  db: Executor,
  jobs: RecordingJobSink,
  world: World,
  options: {
    projectId?: number;
    at: Date;
    kind: 'new' | 'incremental' | 'full';
    lots?: (planned: number) => number;
    tx?: RunTx;
  },
): Promise<void> {
  const { at, kind } = options;
  const tx: RunTx = options.tx ?? ((fn) => db.transaction(fn));
  const projectId = options.projectId ?? (await requireDefaultProjectId(db));
  const storedProject = await readProjectById(db, projectId);
  const projectRank =
    storedProject === null ? 1 : (world.projects.find((candidate) => candidate.slug === storedProject.slug)?.rank ?? 1);
  const plan = await tx((t) => planStarredPass(t, jobs, { projectId, kind }, at));
  if (plan.status !== 'planned') return;
  const metadata = repoMetadata(world);
  const lots = await readStarredRunLots(db, plan.runId);
  const finished = options.lots === undefined ? lots.length : options.lots(lots.length);
  const planned = lots.slice(0, finished);
  // The lists of LOTS_PER_WRITE lots (about 500 people) written at once, then their lots finished in order:
  // the same rows as one transaction per person (writeStarredLists), in far fewer round trips.
  for (let start = 0; start < planned.length; start += LOTS_PER_WRITE) {
    const group = planned.slice(start, start + LOTS_PER_WRITE);
    const ends: { lot: number; failed: boolean; cost: number }[] = [];
    const lists: StarredListWrite[] = [];
    let runStartedAt: Date | null = null;
    for (const row of group) {
      const lot = await readStarredLot(db, plan.runId, row.lot);
      if (lot === null) throw new Error(`the lot ${row.lot} of the pass ${plan.runId} was not written`);
      runStartedAt = lot.runStartedAt;
      let failed = false;
      let cost = 0;
      for (const target of await readStarredLotPeople(db, lot)) {
        const person = personByLogin(world, projectRank, target.login);
        if (person === undefined) throw new Error(`the person ${target.login} is not in the world`);
        const list = person.starredList;
        if (person.goneAt !== null) {
          cost += 1;
          await tx((t) => markPersonGone(t, jobs, { projectId: lot.projectId, personId: target.personId }, at));
          continue;
        }
        if (list.state === 'pending') {
          failed = true;
          continue;
        }
        cost += Math.max(1, Math.ceil(list.stars.length / starredRules.pageSize));
        if (list.state === 'hidden') {
          lists.push({ personId: target.personId, hidden: true });
          continue;
        }
        lists.push({
          personId: target.personId,
          stars: list.stars.map((star) => ({ ...metadata(star.repoGithubId), starredAt: star.starredAt })),
          totalCount: list.state === 'capped' ? null : list.stars.length,
          reachedCap: list.state === 'capped',
          stoppedAtPoint: false,
        });
      }
      ends.push({ lot: row.lot, failed, cost });
    }
    const startedAt = runStartedAt;
    if (startedAt !== null && lists.length > 0) {
      await tx((t) => writeStarredLists(t, { runStartedAt: startedAt, kind, lists }, at));
    }
    for (const end of ends) {
      await tx((t) => finishStarredLot(t, jobs, { runId: plan.runId, ...end }, at));
    }
  }
}

export const starredNewStep: WriterStep = {
  step: 5,
  fiche: '13',
  name: 'starred_new pass',
  async run(ctx) {
    const { db, world, jobs } = ctx;
    const tx = runTx(ctx);
    const day1 = world.meta.stage === 'day1';
    for (const projectId of await readAllProjectIds(db)) {
      await runStarredPass(db, jobs, world, {
        projectId,
        at: world.timeline.starredNew,
        kind: 'new',
        tx,
        ...(day1 ? { lots: (planned: number) => Math.min(planned - 1, Math.ceil(planned * DAY1_SHARE)) } : {}),
      });
    }
  },
};
