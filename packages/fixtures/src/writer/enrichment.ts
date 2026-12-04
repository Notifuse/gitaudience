import { createHash } from 'node:crypto';
import type { Executor } from '@gitaudience/db';
import { readActiveApiTokens, storedTokenHash } from '@gitaudience/db/auth/read';
import { listTargetProfiles, readConfigSettings, readConfigVersion } from '@gitaudience/db/config/read';
import {
  readActiveProfileVersions,
  readEnrichmentPhase,
  readProfileLeads,
  readSnapshotProfiles,
} from '@gitaudience/db/enrichment/read';
import {
  closeLock,
  deleteLockDossier,
  markDossierRead,
  markDossierSaved,
  markPersonRead,
  openEnrichmentPhase,
  recordAcceptedEnrichment,
  recordSchemaRefusal,
  recordToolsProof,
  saveLockDossier,
  shareProject,
} from '@gitaudience/db/enrichment/write';
import { countServable, readGithubIdsOf, readSecondServiceCandidates } from '@gitaudience/db/fixtures/read';
import { takeLocksForFixtures } from '@gitaudience/db/fixtures/write';
import { applyPersonEvent, lockPerson } from '@gitaudience/db/lifecycle/write';
import { readProjectById, readProjects } from '@gitaudience/db/projects/read';
import {
  ALL_TOOLS_SEEN,
  checkCrawlDossier,
  checkPayload,
  enrichmentRules,
  githubUrlOf,
  payloadSchemaFor,
  reviewPayload,
  type StoredConfig,
  type StoredCrawlDossier,
  sampledForReview,
  storedCrawlDossierSchema,
} from '@gitaudience/shared';
import { type AnswerSnapshot, renderDossier, renderPayload, type WorldAnswer } from '../world/agent.js';
import { worldProfiles } from '../world/config.js';
import { specialCases } from '../world/plan.js';
import { PERSON_ID_BASE } from '../world/pools.js';
import {
  answerSnapshot,
  PROFILE_REFS,
  type ProfileRef,
  sameSnapshot,
  type WorldSnapshot,
  worldSnapshotAt,
} from '../world/snapshots.js';
import type { World, WorldPerson, WorldProject } from '../world/types.js';
import type { RecordingJobSink } from './jobs.js';
import { type RunTx, runTx, type WriterContext, type WriterStep } from './step.js';

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;

export const SERVED_SHARE = 0.85;
export const CALIBRATION_STAGE_SERVED = 30;
export const SERVED_PER_CALL = enrichmentRules.nextPeopleMax;
const CALIBRATION_DAYS = 2;

export function launchOf(world: World): Date | null {
  if (world.meta.stage === 'calibration') return null;
  return new Date(world.timeline.enrichFrom.getTime() + CALIBRATION_DAYS * DAY_MS);
}

export const LOCK_SERIES = { first: '8000', daily: '9000', team: 'a000' } as const;
export type LockSeries = (typeof LOCK_SERIES)[keyof typeof LOCK_SERIES];

export const IMPOSED_LOCK_SERIES = { '8000': 'b800', '9000': 'b900', a000: 'ba00' } as const;

/**
 * Deterministic `lock_id` generator (v17, fiche 23):
 * `<seedHex8>-<projectRankHex4>-4000-<series>-<counterHex12>` so `lock_id` is
 * unique across all projects in the database.
 */
export function fixtureLockIds(
  world: World,
  series: LockSeries | (typeof IMPOSED_LOCK_SERIES)[LockSeries] = LOCK_SERIES.first,
  options: { outOfTheDraw?: boolean; projectRank?: number } = {},
): () => string {
  let count = 0;
  const seed = (world.meta.seed >>> 0).toString(16).padStart(8, '0');
  const rank = ((options.projectRank ?? 1) & 0xffff).toString(16).padStart(4, '0');
  return () => {
    for (;;) {
      count += 1;
      const id = `${seed}-${rank}-4000-${series}-${count.toString(16).padStart(12, '0')}`;
      if (options.outOfTheDraw !== true || !sampledForReview(id)) return id;
    }
  };
}

function imposed(project: WorldProject, githubId: number): boolean {
  if (!project.primary || project.personCount < specialCases.length) return false;
  const local = githubId - PERSON_ID_BASE - project.personOffset;
  return local >= 0 && local < specialCases.length;
}

const CAPABILITY_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function fixtureCapability(world: World, lockId: string, role: 'crawl' | 'decide'): string {
  const rank = lockId.slice(9, 13);
  const series = lockId.slice(19, 23);
  const index = Number.parseInt(lockId.slice(-12), 16);
  return world.stream(`capability_${series}_${rank}`, index, role).token(43, CAPABILITY_ALPHABET);
}

function capabilityHash(capability: string): Buffer {
  return createHash('sha256').update(capability, 'utf8').digest();
}

export function personOfGithubId(world: World, githubId: number): WorldPerson | undefined {
  const index = githubId - PERSON_ID_BASE;
  return Number.isInteger(index) && index >= 0 && index < world.personCount ? world.person(index) : undefined;
}

export async function agentTokenId(db: Executor, projectId: number, project: WorldProject): Promise<number> {
  const token = project.tokens.find((candidate) => candidate.scope === 'agent');
  if (token === undefined) throw new Error(`project ${project.slug} has no agent token`);
  const hash = storedTokenHash(token.secret);
  const row = (await readActiveApiTokens(db, projectId)).find((candidate) => candidate.hash === hash);
  if (row === undefined) throw new Error(`the agent token of ${project.slug} was not written`);
  return row.id;
}

export async function worldProfileIds(db: Executor, projectId: number): Promise<Partial<Record<ProfileRef, number>>> {
  const rows = await listTargetProfiles(db, projectId);
  const ids: Partial<Record<ProfileRef, number>> = {};
  for (const ref of PROFILE_REFS) {
    const row = rows.find((candidate) => candidate.name === worldProfiles[ref].name);
    if (row !== undefined) ids[ref] = row.id;
  }
  return ids;
}

interface TakenLock {
  personId: number;
  lockId: string;
  crawl: string;
  decide: string;
  configVersion: number;
  profileVersions: Readonly<Record<string, number>>;
  at: Date;
}

interface Agent {
  db: Executor;
  tx: RunTx;
  projectId: number;
  project: WorldProject;
  jobs: RecordingJobSink;
  world: World;
  tokenId: number;
  lockIds: () => string;
  imposedLockIds: () => string;
  configs: Map<number, StoredConfig>;
}

async function nextPeople(
  agent: Agent,
  at: Date,
  options: { n: number; calibrationOnly: boolean; personIds?: readonly number[] },
): Promise<TakenLock[]> {
  return agent.tx(async (tx) => {
    const settings = await shareProject(tx, agent.projectId);
    if (settings === null || settings.configVersion === null) throw new Error('nothing published for next_people');
    const generated: Array<{ lockId: string; crawl: string; decide: string }> = [];
    const profileVersions = await readActiveProfileVersions(tx, agent.projectId);
    const taken = await takeLocksForFixtures(
      tx,
      {
        projectId: agent.projectId,
        tokenId: agent.tokenId,
        n: options.n,
        calibrationOnly: options.calibrationOnly,
        configVersion: settings.configVersion,
        profileVersions,
        mcpServerNameRevision: settings.mcpServerNameRevision,
        lockMinutes: enrichmentRules.lockMinutes,
        ...(options.personIds === undefined ? {} : { personIds: options.personIds }),
        async locksFor(picked) {
          const githubIds = await readGithubIdsOf(
            tx,
            picked.map((person) => person.personId),
          );
          return picked.map((person) => {
            const lockId = imposed(agent.project, githubIds.get(person.personId) ?? -1)
              ? agent.imposedLockIds()
              : agent.lockIds();
            const lock = {
              lockId,
              crawl: fixtureCapability(agent.world, lockId, 'crawl'),
              decide: fixtureCapability(agent.world, lockId, 'decide'),
            };
            generated.push(lock);
            return {
              lockId,
              crawlCapabilityHash: capabilityHash(lock.crawl),
              decideCapabilityHash: capabilityHash(lock.decide),
            };
          });
        },
      },
      at,
    );
    const byLockId = new Map(generated.map((lock) => [lock.lockId, lock]));
    const configVersion = settings.configVersion;
    return taken.flatMap((lock) => {
      const capabilities = byLockId.get(lock.lockId);
      return capabilities === undefined
        ? []
        : [
            {
              personId: lock.personId,
              lockId: lock.lockId,
              crawl: capabilities.crawl,
              decide: capabilities.decide,
              configVersion,
              profileVersions,
              at,
            },
          ];
    });
  });
}

async function configOf(agent: Agent, version: number): Promise<StoredConfig> {
  const known = agent.configs.get(version);
  if (known !== undefined) return known;
  const row = await readConfigVersion(agent.db, agent.projectId, version);
  if (row === null) throw new Error(`no configuration version ${version}`);
  agent.configs.set(version, row.config);
  return row.config;
}

function snapshotKey(snapshot: Readonly<Record<string, number>>): string {
  return JSON.stringify(Object.entries(snapshot).sort(([a], [b]) => Number(a) - Number(b)));
}

async function answer(agent: Agent, lock: TakenLock, person: WorldPerson, response: WorldAnswer): Promise<void> {
  const { db, tx: runInTx, projectId, project, jobs, world } = agent;
  const at = (seconds: number) => new Date(lock.at.getTime() + seconds * SECOND_MS);
  const read = await markPersonRead(
    db,
    { projectId, lockId: lock.lockId, tokenId: agent.tokenId, capabilityHash: capabilityHash(lock.crawl) },
    at(10),
  );
  if (read === null) throw new Error(`get_person refused on the lock of ${person.login}`);
  const { personId } = lock;
  if (response.kind === 'skip') {
    await runInTx(async (tx) => {
      await lockPerson(tx, personId, projectId);
      await closeLock(tx, lock.lockId, 'skipped');
      await deleteLockDossier(tx, lock.lockId);
      await applyPersonEvent(tx, jobs, {
        projectId,
        personId,
        event: { type: 'skipped', reason: response.reason, lockId: lock.lockId },
        now: at(60),
      });
    });
    return;
  }

  const employer = person.intent.employer === null ? null : (world.employers[person.intent.employer] ?? null);
  const saveAnswer = response.kind === 'save' ? response : { kind: 'save' as const, motive: null, model: '' };
  const checked = checkCrawlDossier(renderDossier(person, employer, saveAnswer), {
    githubUrl: githubUrlOf(person.login),
    webSearch: false,
    lockId: lock.lockId,
    capability: fixtureCapability(world, lock.lockId, 'crawl'),
  });
  if (!checked.success) throw new Error(`the dossier of ${person.login}: ${JSON.stringify(checked.issues)}`);
  const dossier: StoredCrawlDossier = storedCrawlDossierSchema.parse(checked.data);
  await runInTx(async (tx) => {
    await lockPerson(tx, personId, projectId);
    const saved = await saveLockDossier(tx, { personId, lockId: lock.lockId, crawlDossier: dossier }, at(20));
    if (saved !== 'saved') throw new Error(`save_dossier: ${saved}`);
    await markDossierSaved(tx, lock.lockId);
  });
  const opened = await markDossierRead(
    db,
    { projectId, lockId: lock.lockId, tokenId: agent.tokenId, capabilityHash: capabilityHash(lock.decide) },
    at(30),
  );
  if (opened === null) throw new Error(`get_dossier refused on the lock of ${person.login}`);

  const config = await configOf(agent, lock.configVersion);
  const attempt = (payloadOf: (snapshot: AnswerSnapshot) => unknown, now: Date) =>
    runInTx(async (tx) => {
      await lockPerson(tx, personId, projectId);
      const tools = await readProjectById(tx, projectId);
      const mayWrite = tools?.subagentToolsCheckedAt === null;
      const published =
        (await shareProject(tx, projectId, mayWrite ? 'no key update' : 'share'))?.configVersion ?? null;
      if (published !== lock.configVersion) throw new Error('save_enrichment would answer config_outdated');
      const profiles = await readSnapshotProfiles(tx, projectId, lock.profileVersions);
      const ids: Partial<Record<ProfileRef, number>> = {};
      for (const profile of profiles) {
        const ref = PROFILE_REFS.find((candidate) => worldProfiles[candidate].name === profile.name);
        if (ref !== undefined) ids[ref] = profile.id;
      }
      const snapshot = worldSnapshotAt(world, lock.at, project.primary);
      if (snapshot === null) throw new Error('a lock before the first publication');
      const schema = payloadSchemaFor(
        { projectId, configVersion: lock.configVersion, profilesRevision: snapshotKey(lock.profileVersions) },
        config,
        profiles.map((profile) => ({ id: profile.id, description: profile.description, focus: profile.focus })),
      ).schema;
      const checkedPayload = checkPayload(payloadOf(answerSnapshot(world, snapshot, ids)), schema, dossier);
      if (!checkedPayload.success) {
        await recordSchemaRefusal(tx, jobs, { projectId, lockId: lock.lockId, personId }, now);
        return 'refused' as const;
      }
      // The leads of the profile (#144), read as `save_enrichment` reads them, from the row locked above.
      const profileLeads = await readProfileLeads(tx, projectId, personId);
      if (profileLeads === null) throw new Error(`the person ${person.login} is no longer in its project`);
      const review = reviewPayload(checkedPayload.data, dossier, {
        lockId: lock.lockId,
        phase: await readEnrichmentPhase(tx, projectId),
        facts: config.facts,
        profileLeads,
      });
      const recorded = await recordAcceptedEnrichment(
        tx,
        jobs,
        {
          projectId,
          personId,
          lockId: lock.lockId,
          tokenId: agent.tokenId,
          configVersion: lock.configVersion,
          profileVersions: lock.profileVersions,
          modelDeclared: response.kind === 'save' ? response.model : null,
          payload: checkedPayload.data,
          crawlDossier: dossier,
          review,
        },
        now,
      );
      if (recorded === null) throw new Error(`the lock of ${person.login} is no longer active`);
      if (mayWrite && recorded.closed.toolsSeen === ALL_TOOLS_SEEN)
        await recordToolsProof(tx, projectId, recorded.closed.mcpServerNameRevision, now);
      return 'saved' as const;
    });

  if (response.kind === 'refuse') {
    for (let refusal = 1; refusal <= enrichmentRules.refusalsMax; refusal += 1) {
      const outcome = await attempt(
        (snapshot) => {
          const { summary: _summary, ...payload } = renderPayload(person, employer, saveAnswer, snapshot);
          return payload;
        },
        at(30 + refusal * 10),
      );
      if (outcome !== 'refused') throw new Error(`the refusal of ${person.login} was accepted`);
    }
    return;
  }
  const outcome = await attempt((snapshot) => renderPayload(person, employer, response, snapshot), at(60));
  if (outcome !== 'saved') throw new Error(`the payload of ${person.login} was refused`);
}

async function serve(
  agent: Agent,
  options: { calibrationOnly: boolean; limit: number; from: Date; every: number },
): Promise<number> {
  let served = 0;
  let time = options.from.getTime();
  while (served < options.limit) {
    const n = Math.min(SERVED_PER_CALL, options.limit - served);
    const taken = await nextPeople(agent, new Date(time), { n, calibrationOnly: options.calibrationOnly });
    if (taken.length === 0) break;
    const githubIds = await readGithubIdsOf(
      agent.db,
      taken.map((lock) => lock.personId),
    );
    for (const lock of taken) {
      const person = personOfGithubId(agent.world, githubIds.get(lock.personId) ?? -1);
      const first = person?.agent[0];
      if (person === undefined || first === undefined) throw new Error(`no answer of the world for ${lock.personId}`);
      served += 1;
      await answer(agent, lock, person, first);
    }
    time += options.every;
  }
  return served;
}

async function agentOf(
  ctx: WriterContext,
  project: WorldProject,
  projectId: number,
  series: LockSeries,
): Promise<Agent> {
  const { db, world, jobs } = ctx;
  return {
    db,
    tx: runTx(ctx),
    projectId,
    project,
    jobs,
    world,
    tokenId: await agentTokenId(db, projectId, project),
    lockIds: fixtureLockIds(world, series, { projectRank: project.rank }),
    imposedLockIds: fixtureLockIds(world, IMPOSED_LOCK_SERIES[series], {
      outOfTheDraw: true,
      projectRank: project.rank,
    }),
    configs: new Map(),
  };
}

export const enrichmentStep: WriterStep = {
  step: 6,
  fiche: '14',
  name: 'calibration and enrichments',
  async run(ctx) {
    const { db, world } = ctx;
    const tx = runTx(ctx);
    const { enrichFrom, enrichTo } = world.timeline;
    const rows = await readProjects(db);
    const calibrationEnd = launchOf(world) ?? new Date(enrichFrom.getTime() + CALIBRATION_DAYS * DAY_MS);
    const calibrationLimit =
      world.meta.stage === 'calibration' ? CALIBRATION_STAGE_SERVED : enrichmentRules.calibrationSize;

    for (const project of world.projects) {
      const row = rows.find((candidate) => candidate.slug === project.slug);
      if (row === undefined) throw new Error(`the project ${project.slug} was not written`);
      const agent = await agentOf(ctx, project, row.id, LOCK_SERIES.first);
      const calibrated = await serve(agent, {
        calibrationOnly: true,
        limit: calibrationLimit,
        from: enrichFrom,
        every: Math.floor((calibrationEnd.getTime() - enrichFrom.getTime()) / 6),
      });
      if (world.meta.stage === 'calibration') continue;

      await tx((t) => openEnrichmentPhase(t, agent.projectId, calibrationEnd));
      const servable = await countServable(db, agent.projectId, calibrationEnd);
      const limit = Math.max(0, Math.round((servable + calibrated) * SERVED_SHARE) - calibrated);
      const calls = Math.max(1, Math.ceil(limit / SERVED_PER_CALL));
      await serve(agent, {
        calibrationOnly: false,
        limit,
        from: new Date(calibrationEnd.getTime() + 10 * MINUTE_MS),
        every: Math.floor((enrichTo.getTime() - calibrationEnd.getTime()) / (calls + 1)),
      });
    }
  },
};

export function secondServiceTime(eventAt: Date, now: Date): Date | null {
  const latest = now.getTime() - 2 * MINUTE_MS;
  if (eventAt.getTime() >= latest) return null;
  return new Date(Math.min(eventAt.getTime() + 60 * MINUTE_MS, latest));
}

async function snapshotHolds(agent: Agent, snapshot: WorldSnapshot | null): Promise<boolean> {
  if (snapshot === null) return false;
  const settings = await readConfigSettings(agent.db, agent.projectId);
  if (settings.configVersion === null) return false;
  const ids = await worldProfileIds(agent.db, agent.projectId);
  const profileVersions = await readActiveProfileVersions(agent.db, agent.projectId);
  return sameSnapshot(snapshot, { configVersion: settings.configVersion, profileVersions }, ids);
}

async function serveAgainForProject(
  ctx: WriterContext,
  project: WorldProject,
  projectId: number,
  series: LockSeries,
): Promise<void> {
  const agent = await agentOf(ctx, project, projectId, series);
  const { world } = ctx;
  for (const candidate of await readSecondServiceCandidates(ctx.db, agent.projectId)) {
    if (candidate.eventAt === null) continue;
    const person = personOfGithubId(world, candidate.githubId);
    const response = person?.agent[candidate.played];
    if (person === undefined || response === undefined) continue;
    const at = secondServiceTime(candidate.eventAt, world.meta.now);
    if (at === null) continue;
    if (response.kind === 'save') {
      const answeredAt = new Date(at.getTime() + MINUTE_MS);
      const snapshot = worldSnapshotAt(world, at, project.primary);
      if (snapshot?.configVersion !== worldSnapshotAt(world, answeredAt, project.primary)?.configVersion) continue;
      if (!(await snapshotHolds(agent, snapshot))) continue;
    }
    const [lock] = await nextPeople(agent, at, { n: 1, calibrationOnly: false, personIds: [candidate.personId] });
    if (lock === undefined) continue;
    await answer(agent, lock, person, response);
  }
}

export const secondServiceDailyStep: WriterStep = {
  step: 7,
  fiche: '18',
  name: 'second service after the daily passes',
  async run(ctx) {
    const rows = await readProjects(ctx.db);
    for (const project of ctx.world.projects) {
      const row = rows.find((candidate) => candidate.slug === project.slug);
      if (row === undefined) continue;
      await serveAgainForProject(ctx, project, row.id, LOCK_SERIES.daily);
    }
  },
};

export const secondServiceTeamStep: WriterStep = {
  step: 8,
  fiche: '18',
  name: 'second service after the team work',
  async run(ctx) {
    const primary = ctx.world.projects.find((project) => project.primary) ?? ctx.world.projects[0];
    if (primary === undefined) return;
    const rows = await readProjects(ctx.db);
    const row = rows.find((candidate) => candidate.slug === primary.slug);
    if (row === undefined) return;
    await serveAgainForProject(ctx, primary, row.id, LOCK_SERIES.team);
  },
};
