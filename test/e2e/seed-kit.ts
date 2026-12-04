import { createDb, type Executor, schema } from '@gitaudience/db';
import { findMemberByEmail, readActiveMembers } from '@gitaudience/db/auth/read';
import { applyPersonEvent, lockPerson } from '@gitaudience/db/lifecycle/write';
import { setProjectOnboardingStep } from '@gitaudience/db/projects/write';
import { ONBOARDING_DONE, type StoredCrawlDossier, type StoredPayload } from '@gitaudience/shared';
import { asc, eq } from 'drizzle-orm';
import pg from 'pg';
import {
  ensureDefaultProjectId,
  makeApiToken,
  makeConfigVersion,
  makeEnrichment,
  makeLock,
  makeMember,
  makePerson,
  makePersonInState,
  makeProject,
  makeTargetProfile,
} from '../factories/index.js';
import { RecordingJobSink } from '../support/jobs.js';
import { sampleCustomersConfig, sampleCustomersProfiles } from '../support/sample-config.js';

/**
 * Shared helpers for the e2e seed scripts (`people-seed.ts`, `reports-seed.ts`,
 * `companies-seed.ts`, `dashboard-seed.ts`, `enrichment-seed.ts`,
 * `settings-seed.ts`): writes data into the e2e Postgres via factories and
 * planned writes (`AGENTS.md` §7: enrichment states strictly via
 * `applyPersonEvent`, never raw SQL).
 */

function injected(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '')
    throw new Error(`${name} is required: run the scenario by seedWith (people.ts)`);
  return value;
}

/** The `now` of the scenario, injected by the journey (`seedWith`, `E2E_NOW`). */
export const NOW = new Date(injected('E2E_NOW'));
if (Number.isNaN(NOW.getTime())) throw new Error('E2E_NOW is not a date');
export const HOUR = 60 * 60 * 1000;
/**
 * Unique per-call run base (`seedWith`, `E2E_RUN`): spaced 10 apart, supporting
 * up to 9,999 unique numbers per scenario (enough for the 510-person limit tests).
 */
export const BASE = Number(injected('E2E_RUN'));
if (!Number.isSafeInteger(BASE) || BASE <= 0) throw new Error('E2E_RUN is not a positive integer');
export const TAG = BASE.toString(36);

export type Seeded = Record<string, number | string>;

export function draft(kind: 'draft' | 'draft-full' | 'draft-v2') {
  const config = sampleCustomersConfig();
  const profiles = sampleCustomersProfiles();
  const facts =
    kind === 'draft-v2'
      ? config.facts
          .filter((fact) => fact.key !== 'employment')
          .map((fact) =>
            fact.key === 'roles'
              ? { ...fact, options: (fact.options ?? []).filter((option) => option.key !== 'student') }
              : fact,
          )
      : config.facts;
  return {
    ...config,
    project: { summary: 'An automation tool for teams, and a paid offer for companies.' },
    facts,
    draft_profiles: kind === 'draft' ? profiles : [],
  };
}

export async function ownerId(db: Executor): Promise<number> {
  const owner = (await readActiveMembers(db)).find((member) => member.role === 'owner');
  if (owner === undefined) throw new Error('log the owner in first: no owner member');
  return owner.id;
}

export async function ensureDefaultProject(db: Executor): Promise<{ id: number; slug: string; repoFullName: string }> {
  const [existing] = await db
    .select({ id: schema.projects.id, slug: schema.projects.slug, repoFullName: schema.projects.repoFullName })
    .from(schema.projects)
    .orderBy(asc(schema.projects.id))
    .limit(1);
  if (existing !== undefined) return existing;
  const created = await makeProject(db, {
    slug: 'project-1',
    repoFullName: 'acme/repo-1',
    repoOwnerLogin: 'acme',
    repoOwnerGithubId: 900_001,
    mcpServerName: 'gitaudience',
    onboardingStep: 2,
  });
  return { id: created.id, slug: created.slug, repoFullName: created.repoFullName };
}

export async function projectIdBySlug(db: Executor, slug?: string): Promise<number> {
  if (slug === undefined || slug === '') return (await ensureDefaultProject(db)).id;
  const [row] = await db
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .where(eq(schema.projects.slug, slug))
    .limit(1);
  if (row === undefined) throw new Error(`project slug not found: ${slug}`);
  return row.id;
}

/** Publishes v1 config + sample profiles on a seeded project so reports and instructions open cleanly. */
export async function ensureProjectPublished(db: Executor, projectId: number): Promise<void> {
  const [proj] = await db
    .select({ configVersion: schema.projects.configVersion })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
    .limit(1);
  if (proj?.configVersion !== null && proj?.configVersion !== undefined) return;
  const actor = await ownerId(db);
  const config = sampleCustomersConfig();
  await makeConfigVersion(db, {
    projectId,
    version: 1,
    config: {
      ...config,
      project: { summary: 'An automation tool for teams, and a paid offer for companies.' },
    },
    publishedBy: actor,
    publishedAt: NOW,
  });
  await db.update(schema.projects).set({ configVersion: 1 }).where(eq(schema.projects.id, projectId));
  const profiles = sampleCustomersProfiles();
  for (const [index, profile] of profiles.entries()) {
    await makeTargetProfile(db, {
      projectId,
      name: profile.name,
      description: profile.description,
      focus: profile.focus,
      displayOrder: index,
      publishedBy: actor,
      publishedAt: NOW,
    });
  }
  await setProjectOnboardingStep(db, projectId, ONBOARDING_DONE);
}

/** « Relancer l'enrichissement » by the owner (E14), as PeopleModule does it: the person's row lock, then the event. */
export async function relaunch(db: Executor, personId: number, at: Date): Promise<void> {
  const actor = await ownerId(db);
  await db.transaction(async (tx) => {
    const locked = await lockPerson(tx, personId);
    await applyPersonEvent(tx, new RecordingJobSink(), {
      projectId: locked.projectId,
      personId,
      event: { type: 'relaunched', actor },
      now: at,
    });
  });
}

let count = 0;
/**
 * A unique number for this scenario run: githubId, lock id, token.
 * Runs are spaced 10 apart with a 10,000 stride so up to 9,999 IDs never collide.
 */
export function next(): number {
  count += 1;
  if (count >= 10_000) throw new Error('a scenario takes 9,999 numbers at most');
  return BASE * 10_000 + count;
}

/** One token of the owner for every lock of the run (scoped to `projectId`). */
export async function token(db: Executor, projectId?: number): Promise<number> {
  const n = next();
  const pid = projectId ?? (await ensureDefaultProjectId(db));
  const created = await makeApiToken(db, {
    projectId: pid,
    name: `e2e ${n}`,
    prefix: `ga_e2e_${n}`,
    hash: `e2e-${n}`,
    createdBy: await ownerId(db),
  });
  return created.id;
}

export async function enrich(
  db: Executor,
  tokenId: number,
  personId: number,
  values: {
    reviewState?: 'ok' | 'to_review';
    payload?: StoredPayload;
    crawlDossier?: StoredCrawlDossier;
    agentReview?: string | null;
    serverReview?: string | null;
    at?: Date;
  } = {},
): Promise<number> {
  const now = values.at ?? NOW;
  const lockId = `00000000-0000-4000-8000-${next().toString(16).padStart(12, '0').slice(-12)}`;
  const lock = await makeLock(db, { personId, tokenId, lockId }, { now });
  const enrichment = await makeEnrichment(
    db,
    {
      personId,
      lockId: lock.lockId,
      modelDeclared: 'Claude Sonnet',
      ...(values.reviewState === undefined ? {} : { reviewState: values.reviewState }),
      ...(values.payload === undefined ? {} : { payload: values.payload }),
      ...(values.crawlDossier === undefined ? {} : { crawlDossier: values.crawlDossier }),
      ...(values.agentReview === undefined ? {} : { agentReview: values.agentReview }),
      ...(values.serverReview === undefined ? {} : { serverReview: values.serverReview }),
    },
    { now },
  );
  return enrichment.id;
}

/** A person of this run: its login carries the tag, its first star `minutesAgo` before now. */
export async function person(
  db: Executor,
  login: string,
  overrides: Partial<typeof schema.people.$inferInsert> = {},
  minutesAgo = 0,
) {
  return makePerson(
    db,
    {
      githubId: next(),
      login: `${login}-${TAG}`,
      name: overrides.name ?? null,
      firstStarredAt: new Date(NOW.getTime() - (minutesAgo + 60) * 60_000),
      ...overrides,
    },
    { now: NOW },
  );
}

/**
 * Seeds `total` processed people on `projectId` strictly via `makePersonInState`
 * -> `applyPersonEvent` (`skipped`, which sets `enrichment_counted = true` /
 * `processed = true` per model §4.3, T25.10, T25.13, AGENTS.md §7).
 */
export async function seedProcessedPeople(
  db: Executor,
  projectId: number,
  total: number,
  prefix: string,
): Promise<void> {
  for (let index = 0; index < total; index += 1) {
    await makePersonInState(
      db,
      'skipped',
      {
        projectId,
        githubId: next(),
        login: `${prefix}-${index}-${TAG}`,
        name: `Processed ${index} ${TAG}`,
        firstStarredAt: new Date(NOW.getTime() - (index + 1) * 60_000),
      },
      { now: NOW },
    );
  }
}

export type Scenario = (db: Executor, ...args: string[]) => Promise<Seeded>;

/**
 * CLI entrypoint for e2e seed scripts:
 * - `draft`, `draft-full`, `draft-v2`: prints sample config JSON;
 * - `project`: ensures the default project exists and prints `{ id, slug, repoFullName }`;
 * - `step <n> [slug]`: updates `projects.onboarding_step` via planned write;
 * - `member <email>`: creates/returns a member;
 * - `projects-two`: creates two completed projects (`orbit` and `beacon`) with published configs;
 * - `limit-510 [slug]`: seeds 510 processed people on `slug` (default `orbit`) via `applyPersonEvent`;
 * - any script-specific scenario name.
 */
export async function runSeed(scenarios: Record<string, Scenario>): Promise<void> {
  const [scenario, ...args] = process.argv.slice(2);
  if (scenario === 'draft' || scenario === 'draft-full' || scenario === 'draft-v2') {
    process.stdout.write(`${JSON.stringify(draft(scenario))}\n`);
    return;
  }
  const url = process.env.E2E_DATABASE_URL;
  if (url === undefined) throw new Error('E2E_DATABASE_URL is required');
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const db = createDb(pool);
    let seeded: Seeded;
    if (scenario === 'project') {
      seeded = await ensureDefaultProject(db);
    } else if (scenario === 'step') {
      const pid = await projectIdBySlug(db, args[1]);
      const stepValue = Number(args[0]);
      await setProjectOnboardingStep(db, pid, stepValue);
      seeded = { step: stepValue };
    } else if (scenario === 'member') {
      const email = args[0] ?? '';
      const role = args[1] === 'owner' ? 'owner' : 'member';
      const found = await findMemberByEmail(db, email);
      seeded = { id: found?.id ?? (await makeMember(db, { email, role })).id };
    } else if (scenario === 'projects-two') {
      const existingOrbit = await db.select().from(schema.projects).where(eq(schema.projects.slug, 'orbit')).limit(1);
      const orbit =
        existingOrbit[0] ??
        (await makeProject(db, {
          slug: 'orbit',
          repoFullName: 'neravo/orbit',
          repoOwnerLogin: 'neravo',
          repoOwnerGithubId: 4_000_000_000_001,
          repoGithubId: 3_000_000_000_001,
          stargazerCountApi: 1200,
          mcpServerName: 'gitaudience-orbit',
          onboardingStep: ONBOARDING_DONE,
        }));
      await ensureProjectPublished(db, orbit.id);

      const existingBeacon = await db.select().from(schema.projects).where(eq(schema.projects.slug, 'beacon')).limit(1);
      const beacon =
        existingBeacon[0] ??
        (await makeProject(db, {
          slug: 'beacon',
          repoFullName: 'neravo/beacon',
          repoOwnerLogin: 'neravo',
          repoOwnerGithubId: 4_000_000_000_001,
          repoGithubId: 3_000_000_000_002,
          stargazerCountApi: 80,
          mcpServerName: 'gitaudience-beacon',
          onboardingStep: ONBOARDING_DONE,
        }));
      await ensureProjectPublished(db, beacon.id);

      // Seed distinct review cases and stargazers per project so tab switching proves isolation (T24.8).
      const orbitTok = await token(db, orbit.id);
      const orbitReview = await person(db, 'orb-rev', { projectId: orbit.id, name: 'Olivia Orbit' }, 5);
      await enrich(db, orbitTok, orbitReview.id, { reviewState: 'to_review', agentReview: 'low_confidence' });
      const beaconTok = await token(db, beacon.id);
      const beaconP1 = await person(db, 'bcn-p1', { projectId: beacon.id, name: 'Bruno Beacon' }, 5);
      await enrich(db, beaconTok, beaconP1.id, { reviewState: 'ok' });

      seeded = {
        orbitId: orbit.id,
        orbitSlug: orbit.slug,
        beaconId: beacon.id,
        beaconSlug: beacon.slug,
      };
    } else if (scenario === 'limit-510') {
      const targetSlug = args[0] ?? 'orbit';
      const pid = await projectIdBySlug(db, targetSlug);
      await seedProcessedPeople(db, pid, 510, `lim-${targetSlug}`);
      seeded = { slug: targetSlug, seeded: 510 };
    } else {
      const write = scenario === undefined ? undefined : scenarios[scenario];
      if (write === undefined) throw new Error(`unknown scenario ${scenario ?? ''}`);
      seeded = await write(db, ...args);
    }
    process.stdout.write(`${JSON.stringify(seeded)}\n`);
  } finally {
    await pool.end();
  }
}

if (process.argv[1]?.endsWith('seed-kit.ts')) {
  await runSeed({});
}
