import type { Executor } from '@gitaudience/db';
import { readProjectById, readProjects } from '@gitaudience/db/projects/read';
import { updateProjectRepoMeta } from '@gitaudience/db/projects/write';
import { readOrgsTargets } from '@gitaudience/db/sync/read';
import {
  finishOwnRepoPass,
  type PersonOrgs,
  type Stargazer,
  startOwnRepoPass,
  writeOwnRepoLot,
  writePeopleOrgs,
} from '@gitaudience/db/sync/write';
import { syncRules } from '@gitaudience/shared';
import { worldProjectPeople } from '../world/build.js';
import type { World, WorldPerson, WorldProfile, WorldProject, WorldRepo } from '../world/types.js';
import type { RecordingJobSink } from './jobs.js';
import { runStarredPass } from './starred.js';
import { type RunTx, runTx, type WriterStep } from './step.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const LOT = syncRules.pageSize * syncRules.pagesPerLot;

type ListedPerson = Pick<WorldPerson, 'githubId' | 'login' | 'profile' | 'profileChange' | 'goneAt'>;

interface ListedStar {
  person: ListedPerson;
  starredAt: Date;
  removedAt: Date | null;
}

function projectStars(world: World, project: WorldProject): ListedStar[] {
  const list: ListedStar[] = [];
  for (const drawn of worldProjectPeople(world, project)) {
    const person: ListedPerson = {
      githubId: drawn.githubId,
      login: drawn.login,
      profile: drawn.profile,
      profileChange: drawn.profileChange,
      goneAt: drawn.goneAt,
    };
    for (const star of drawn.ownStars) {
      if (star.repo !== project.ownRepo.key) continue;
      list.push({ person, starredAt: star.starredAt, removedAt: star.removedAt });
    }
  }
  list.sort((a, b) => a.starredAt.getTime() - b.starredAt.getTime() || a.person.githubId - b.person.githubId);
  return list;
}

function profileAt(person: ListedPerson, at: Date): WorldProfile {
  const change = person.profileChange;
  return change !== null && change.at.getTime() <= at.getTime() ? change.after : person.profile;
}

function listAt(stars: readonly ListedStar[], at: Date): Stargazer[] {
  const time = at.getTime();
  return stars
    .filter(
      (star) =>
        star.starredAt.getTime() <= time &&
        (star.removedAt === null || star.removedAt.getTime() > time) &&
        (star.person.goneAt === null || star.person.goneAt.getTime() > time),
    )
    .map((star) => {
      const profile = profileAt(star.person, at);
      return {
        githubId: star.person.githubId,
        login: star.person.login,
        name: profile.name,
        bio: profile.bio,
        company: profile.company,
        blog: profile.blog,
        location: profile.location,
        twitter: profile.twitter,
        email: profile.email,
        followers: profile.followers,
        publicRepos: profile.publicRepos,
        githubCreatedAt: profile.githubCreatedAt,
        starredAt: star.starredAt,
      };
    });
}

function publicCountAt(repo: WorldRepo, listed: number): number {
  return repo.real && repo.stargazerCountApi !== null ? repo.stargazerCountApi : listed;
}

interface PassPlan {
  at: Date;
  failedLot: number | null;
}

async function runPass(
  db: Executor,
  tx: RunTx,
  jobs: RecordingJobSink,
  world: World,
  repo: WorldRepo,
  projectId: number,
  stars: readonly ListedStar[],
  plan: PassPlan,
): Promise<void> {
  const { at } = plan;
  const list = listAt(stars, at);
  const stored = await readProjectById(db, projectId);
  if (stored === null) throw new Error(`the project for ${repo.fullName} was not written`);
  const pages = Math.max(1, Math.ceil(list.length / syncRules.pageSize));
  const run = await tx((t) => startOwnRepoPass(t, { projectId, expectedPages: pages }, at));
  if (run === null) throw new Error(`the project for ${repo.fullName} does not exist`);
  const lots: Stargazer[][] = [];
  for (let start = 0; start < list.length; start += LOT) lots.push(list.slice(start, start + LOT));
  if (lots.length === 0) lots.push([]);
  const written = plan.failedLot === null ? lots : lots.slice(0, Math.max(0, plan.failedLot - 1));
  let excludedSeen = 0;
  for (const slice of written) {
    const slicePages = Math.max(1, Math.ceil(slice.length / syncRules.pageSize));
    const result = await tx((t) =>
      writeOwnRepoLot(
        t,
        jobs,
        { runId: run.id, projectId, stargazers: slice, pages: slicePages, cost: slicePages },
        at,
      ),
    );
    if (result.status !== 'written') throw new Error(`the pass of ${repo.fullName} ended: ${result.status}`);
    excludedSeen += result.excluded;
  }
  const expected = list.length;
  const publicCount = world.meta.sample === null ? stored.stargazerCountApi : null;
  const paginationComplete = plan.failedLot === null;
  await tx(async (t) => {
    await finishOwnRepoPass(
      t,
      jobs,
      { runId: run.id, projectId, expected, publicCount, excludedSeen, paginationComplete },
      at,
    );
    await jobs.send('github.repo_lookup', { kind: 'project', project_id: projectId });
  });
  await readOrgsAfterPass(db, tx, projectId, stars, at);
  await tx((t) =>
    updateProjectRepoMeta(t, projectId, {
      repoFullName: stored.repoFullName,
      repoOwnerLogin: stored.repoOwnerLogin,
      repoOwnerGithubId: stored.repoOwnerGithubId,
      stargazerCountApi: publicCountAt(repo, list.length),
    }),
  );
}

async function readOrgsAfterPass(
  db: Executor,
  tx: RunTx,
  projectId: number,
  stars: readonly ListedStar[],
  at: Date,
): Promise<void> {
  const known = new Map(stars.map((star) => [star.person.githubId, star.person]));
  const targets = await readOrgsTargets(db, projectId, at, Number.MAX_SAFE_INTEGER);
  const read: PersonOrgs[] = targets.flatMap((target) => {
    const person = known.get(target.githubId);
    return person === undefined ? [] : [{ personId: target.id, orgs: profileAt(person, at).orgs }];
  });
  for (let start = 0; start < read.length; start += syncRules.orgsLot) {
    const lot = read.slice(start, start + syncRules.orgsLot);
    await tx((t) => writePeopleOrgs(t, projectId, lot, at));
  }
}

async function projectIdsBySlug(db: Executor, world: World): Promise<Map<string, number>> {
  const rows = await readProjects(db);
  const ids = new Map<string, number>();
  for (const project of world.projects) {
    const row = rows.find((candidate) => candidate.slug === project.slug);
    if (row === undefined) throw new Error(`the project ${project.slug} was not written`);
    ids.set(project.slug, row.id);
  }
  return ids;
}

export const firstPassStep: WriterStep = {
  step: 3,
  fiche: '12',
  name: 'first pass',
  async run(ctx) {
    const { db, world, jobs } = ctx;
    const tx = runTx(ctx);
    const ids = await projectIdsBySlug(db, world);
    for (const project of world.projects) {
      const projectId = ids.get(project.slug);
      if (projectId === undefined) continue;
      await runPass(db, tx, jobs, world, project.ownRepo, projectId, projectStars(world, project), {
        at: world.timeline.firstPass,
        failedLot: null,
      });
    }
  },
};

function nextDailyRun(time: number): number {
  const day = Math.floor(time / DAY_MS) * DAY_MS;
  const run = day + HOUR_MS;
  return run > time ? run : run + DAY_MS;
}

function passTimes(world: World, stars: readonly ListedStar[]): number[] {
  const { firstPass } = world.timeline;
  const now = world.meta.now.getTime();
  const times = new Set<number>();
  if (world.meta.scenario !== 'perf') {
    for (const star of stars) {
      const events = [star.starredAt, star.removedAt, star.person.profileChange?.at ?? null, star.person.goneAt];
      for (const event of events) {
        if (event === null || event.getTime() <= firstPass.getTime()) continue;
        const run = nextDailyRun(event.getTime());
        if (run < now - HOUR_MS) times.add(run);
      }
    }
  }
  times.add(now - HOUR_MS);
  return [...times].sort((a, b) => a - b);
}

async function passWithLists(
  db: Executor,
  tx: RunTx,
  jobs: RecordingJobSink,
  world: World,
  projectId: number,
  at: Date,
  pass: () => Promise<void>,
): Promise<void> {
  const before = jobs.sent.length;
  await pass();
  if (jobs.sent.slice(before).some((job) => job.name === 'sync.starred_plan')) {
    await runStarredPass(db, jobs, world, { projectId, at, kind: 'new', tx });
  }
}

export async function replayOwnRepoPasses(
  db: Executor,
  world: World,
  repoKey: string,
  times: readonly Date[],
  jobs: RecordingJobSink,
): Promise<void> {
  const project = world.projects.find((candidate) => candidate.ownRepo.key === repoKey);
  const projectId = project === undefined ? undefined : (await projectIdsBySlug(db, world)).get(project.slug);
  if (project === undefined || projectId === undefined) throw new Error(`no "own" repository ${repoKey} in the world`);
  const own = projectStars(world, project);
  const tx: RunTx = (fn) => db.transaction(fn);
  for (const at of times) await runPass(db, tx, jobs, world, project.ownRepo, projectId, own, { at, failedLot: null });
}

export const dailyPassesStep: WriterStep = {
  step: 7,
  fiche: '12',
  name: 'daily passes',
  async run(ctx) {
    const { db, world, jobs } = ctx;
    const tx = runTx(ctx);
    const ids = await projectIdsBySlug(db, world);
    for (const project of world.projects) {
      const projectId = ids.get(project.slug);
      if (projectId === undefined) continue;
      const own = projectStars(world, project);
      for (const time of passTimes(world, own)) {
        await passWithLists(db, tx, jobs, world, projectId, new Date(time), () =>
          runPass(db, tx, jobs, world, project.ownRepo, projectId, own, { at: new Date(time), failedLot: null }),
        );
      }
      for (const incident of project.syncIncidents) {
        await passWithLists(db, tx, jobs, world, projectId, world.meta.now, () =>
          runPass(db, tx, jobs, world, project.ownRepo, projectId, own, {
            at: world.meta.now,
            failedLot: incident.failedLot,
          }),
        );
      }
    }
  },
};
