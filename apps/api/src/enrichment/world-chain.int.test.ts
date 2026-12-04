import { createDb } from '@gitaudience/db';
import { recomputeCompanies } from '@gitaudience/db/companies/write';
import {
  buildWorld,
  fakeGithubScenario,
  peopleTeamPlan,
  renderDossier,
  renderPayload,
  runSeed,
  SERVED_SPECIALS,
  type World,
  type WorldPerson,
  worldConfig,
  worldP1V2Description,
  worldPeople,
  worldProfiles,
  worldProjectPeople,
} from '@gitaudience/fixtures';
import { type DeciderContext, employerKey, type GetInstructionsOutput, suspectOf } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { makeInstallation, makeProject } from '@test/factories/index.js';
import { FakeAgent, type Script } from '@test/fake-agent/agent.js';
import { type FakeGithub, startFakeGithub } from '@test/fake-github/server.js';
import { fakeGithubWorldSchema } from '@test/fake-github/world.js';
import { logIn, startTestApi, TEST_ROOT_EMAIL, type TestApi, TestClock } from '@test/support/api.js';
import { publishV1 } from '@test/support/config.js';
import { workerSource } from '@test/support/env.js';
import { makeReadyApp } from '@test/support/github.js';
import { SequenceIds } from '@test/support/ids.js';
import { makeJob, stopLiveWork } from '@test/support/jobs.js';
import { makeMcpToken } from '@test/support/mcp.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { PeopleOrgsJobs } from '../sync/people-orgs.jobs.js';
import { StarredJobs } from '../sync/starred.jobs.js';
import { SyncJobs } from '../sync/sync.jobs.js';

/**
 * T23.8 (v17, fiche 23): the same dev world (60 people total, primary project
 * `orbit` carrying all special cases and step 8 team work) by two paths. The
 * writer replays the timeline through the write.ts (`runSeed`); the chain
 * serves the world at `now` from the fake GitHub (`--to fake-github`),
 * synced by the real handlers `sync.own_repo` and `sync.starred_lot`, then
 * the fake MCP agent gives each person served the first answer of the world
 * by the tools (`get_person`, `save_dossier`, `get_dossier`, then
 * `save_enrichment`, #108), and the real REST routes `/api/projects/orbit/*`
 * replay config v2, profiles and team work. Both bases are compared on `orbit`
 * by `github_id`, apart from write timestamps (#93).
 */

const now = new Date('2026-11-18T00:00:00.000Z');
const PEOPLE = 60;
const options = { scenario: 'dev', seed: 1, now, stage: 'full', people: PEOPLE } as const;

let world: World;
let primarySlug: string;
let direct: TestDatabase;
let chain: TestDatabase;
let fake: FakeGithub;
let api: TestApi;
let worker: INestApplicationContext;
let agent: FakeAgent;

beforeAll(async () => {
  world = buildWorld(options);
  const primary = world.projects.find((project) => project.primary) ?? world.projects[0];
  if (primary === undefined) throw new Error('world has no primary project');
  primarySlug = primary.slug;

  direct = await createTestDatabase();
  await runSeed(createDb(direct.pool('worker')), { ...options, reset: false });

  chain = await createTestDatabase();
  fake = await startFakeGithub();
  // Start API clock at configV1 so the clock advances monotonically through enrichTo -> configV2 -> team -> now.
  api = await startTestApi(chain, {
    clock: new TestClock(world.timeline.configV1),
    env: { LOG_LEVEL: 'error' },
    ids: new SequenceIds(),
  });
  worker = await bootstrapWorker({
    source: workerSource(chain, { GITHUB_API_URL: fake.url }),
    clock: new TestClock(now),
  });
  await stopLiveWork(worker);
  const superuser = chain.pool('superuser');
  const writer = createDb(chain.pool('worker'));

  // The world at now in the fake GitHub, synced by the real handlers (as T23.19).
  const view = fakeGithubWorldSchema.parse(fakeGithubScenario(options).world);
  const ownViews = view.repositories.filter((repo) => repo.stargazers !== undefined);
  const account = ownViews[0]?.nameWithOwner.split('/')[0] ?? '';
  fake.load({
    world: view,
    app: {
      installations: [
        {
          id: 4242,
          account,
          repository_selection: 'selected',
          repositories: ownViews.map((repo) => repo.nameWithOwner),
        },
      ],
      repositories: ownViews.map((repo) => ({ id: repo.databaseId, full_name: repo.nameWithOwner })),
    },
  });
  const app = await makeReadyApp(writer, fake);
  const ownerGithubId = app.ownerGithubId ?? primary.ownerGithubId;
  await makeInstallation(writer, {
    installationId: 4242,
    githubAppId: app.id,
    accountGithubId: ownerGithubId,
    accountLogin: account,
    repositories: ownViews.map((repo) => ({
      githubId: repo.databaseId,
      ownerId: ownerGithubId,
      fullName: repo.nameWithOwner,
      description: repo.description,
      stargazerCount: repo.stargazerCount,
      isPrivate: false,
    })),
  });

  let primaryProjectId = 0;
  for (const project of world.projects) {
    const repoView = ownViews.find(
      (candidate) => candidate.nameWithOwner.toLowerCase() === project.ownRepo.fullName.toLowerCase(),
    );
    if (repoView === undefined) throw new Error(`missing fake github repo for ${project.ownRepo.fullName}`);
    const row = await makeProject(writer, {
      slug: project.slug,
      repoFullName: repoView.nameWithOwner,
      repoGithubId: repoView.databaseId,
      repoOwnerGithubId: ownerGithubId,
      stargazerCountApi: repoView.stargazerCount,
    });
    if (project.slug === primarySlug) primaryProjectId = row.id;
  }

  // Publish v1 and profiles P1..P3 on the primary project as onboarding does.
  const ownerAtV1 = await logIn(api, TEST_ROOT_EMAIL);
  await publishV1(
    api,
    ownerAtV1,
    superuser,
    {
      ...worldConfig(world, 1),
      draft_profiles: [worldProfiles.p1, worldProfiles.p2, worldProfiles.p3],
    },
    true,
    primarySlug,
  );

  // Sync own repo, orgs, and starred lists on the primary project.
  await worker.get(SyncJobs).ownRepo(makeJob('sync.own_repo', { project_id: primaryProjectId }));
  await worker.get(PeopleOrgsJobs).run(makeJob('people.orgs', { project_id: primaryProjectId }));
  const starred = worker.get(StarredJobs);
  await starred.plan(makeJob('sync.starred_plan', { project_id: primaryProjectId, kind: 'new' }));
  const { rows: lots } = await superuser.query<{ run_id: number; lot: number }>(
    `SELECT l.run_id, l.lot FROM sync_run_lots l JOIN sync_runs r ON r.id = l.run_id
      WHERE r.project_id = $1 AND r.kind = 'starred_new' ORDER BY l.lot`,
    [primaryProjectId],
  );
  for (const lot of lots) await starred.lot(makeJob('sync.starred_lot', { run_id: lot.run_id, lot: lot.lot }));

  // Advance to enrichTo, launch on the whole audience, and run the fake MCP agent on `orbit`.
  api.clock.set(world.timeline.enrichTo);
  const ownerAtEnrich = await logIn(api, TEST_ROOT_EMAIL);
  const launched = await api.request('POST', `/api/projects/${primarySlug}/enrichment/calibration/launch`, {
    cookie: ownerAtEnrich,
  });
  if (launched.status !== 200) throw new Error(`launch answered ${launched.status}: ${await launched.text()}`);
  agent = await FakeAgent.connect(`${api.base}/mcp`, await makeMcpToken(chain, 'agent', primaryProjectId));
  // Each first answer is saved at the instant the writer dated it, so that person_facts.enriched_at, which breaks a
  // tie of the company votes (fiche 17), is the same on both sides. The locks are taken at enrichTo, after every
  // such instant, so that none expires before its save; the clock goes back there before each next_people.
  const answeredAt = await writerAnswerTimes(direct);
  await agent.run(firstAnswers(world, answeredAt), { beforeNext: () => api.clock.set(world.timeline.enrichTo) });

  // Replay step 8 by real REST routes at the dates of the world: config v2 & profiles, then team work.
  api.clock.set(world.timeline.configV2);
  const ownerAtV2 = await logIn(api, TEST_ROOT_EMAIL);
  await replayConfiguration(ownerAtV2, primaryProjectId);
  api.clock.set(world.timeline.teamFrom);
  await replayTeam(await worldSessions(ownerAtV2), primaryProjectId);
  api.clock.set(now);
  await createDb(chain.pool('worker')).transaction((tx) => recomputeCompanies(tx, primaryProjectId, now));
}, 600_000);

async function must(method: string, path: string, cookie: string, body?: unknown): Promise<unknown> {
  const response = await api.request(method, path, { cookie, ...(body === undefined ? {} : { body }) });
  const text = await response.text();
  if (response.status >= 300) throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
  return text === '' ? null : JSON.parse(text);
}

async function chainProfiles(projectId: number): Promise<Map<string, number>> {
  const { rows } = await chain
    .pool('superuser')
    .query<{ id: number; name: string }>('SELECT id, current_name AS name FROM target_profiles WHERE project_id = $1', [
      projectId,
    ]);
  return new Map(rows.map((row) => [row.name, row.id]));
}

async function replayConfiguration(owner: string, projectId: number): Promise<void> {
  const { configV2, p1V2, p3Archived, p4Created } = world.timeline;
  const base = `/api/projects/${primarySlug}/config`;
  api.clock.set(configV2);
  const state = (await must('GET', base, owner)) as { draftRevision: number };
  const saved = (await must('PUT', `${base}/draft`, owner, {
    ...worldConfig(world, 2),
    draft_revision: state.draftRevision,
  })) as { draftRevision: number };
  await must('POST', `${base}/publish`, owner, { draft_revision: saved.draftRevision });
  const profiles = await chainProfiles(projectId);
  api.clock.set(p1V2);
  await must('PUT', `${base}/profiles/${profiles.get(worldProfiles.p1.name)}`, owner, {
    ...worldProfiles.p1,
    description: worldP1V2Description,
  });
  api.clock.set(p3Archived);
  await must('POST', `${base}/profiles/${profiles.get(worldProfiles.p3.name)}/archive`, owner);
  api.clock.set(p4Created);
  await must('POST', `${base}/profiles`, owner, worldProfiles.p4);
}

async function replayTeam(sessions: Map<string, string>, projectId: number): Promise<void> {
  const profiles = await chainProfiles(projectId);
  const sql = chain.pool('superuser');
  const { rows } = await sql.query<{ id: number; github_id: string; login: string }>(
    'SELECT id, github_id::text, login FROM people WHERE project_id = $1',
    [projectId],
  );
  const people = new Map(rows.map((row) => [Number(row.github_id), row]));
  const projectBase = `/api/projects/${primarySlug}`;
  for (const action of peopleTeamPlan(world)) {
    const cookie = sessions.get(action.by);
    if (cookie === undefined) throw new Error(`no session for the member ${action.by}`);
    api.clock.set(action.at);
    if (action.kind === 'requalify') {
      const ids = action.githubIds.flatMap((githubId) => {
        const found = people.get(githubId);
        return found === undefined ? [] : [found.id];
      });
      await must('POST', `${projectBase}/enrichment/requalify`, cookie, { person_ids: ids });
      continue;
    }
    const person = people.get(action.githubId);
    if (person === undefined)
      throw new Error(`the action ${action.kind} names ${action.githubId}, absent from the chain`);
    const base = `${projectBase}/people/${person.id}`;
    switch (action.kind) {
      case 'suspect':
        await must('PUT', `${base}/suspect`, cookie, { value: action.value });
        break;
      case 'exclude':
        await must('DELETE', base, cookie, { confirmation: person.login });
        people.delete(action.githubId);
        break;
      case 'employer':
        await must('PUT', `${base}/overrides/employer`, cookie, { value: action.employer });
        break;
      case 'fact':
        await must('PUT', `${base}/overrides/facts.${action.fact}`, cookie, { value: action.value });
        break;
      case 'fact_removed':
        await must('DELETE', `${base}/overrides/facts.${action.fact}`, cookie);
        break;
      case 'profile': {
        const id = profiles.get(worldProfiles[action.profile].name);
        await must('PUT', `${base}/overrides/profiles.${id}`, cookie, {
          level: action.level,
          ...(action.reason === null ? {} : { reason: action.reason }),
        });
        break;
      }
      case 'decision': {
        const key = employerKey(action.from);
        await must('PUT', `${base}/overrides/company_facts`, cookie, {
          decision: action.decision,
          from_employer_key: key,
        });
        break;
      }
      case 'email_removed':
        await must('POST', `${base}/emails/remove`, cookie, { email: action.email });
        break;
      case 'note':
        await must('PUT', `${base}/notes`, cookie, { body: action.body });
        break;
      case 'relaunch':
        await must('POST', `${base}/relaunch`, cookie);
        break;
      case 'validate':
      case 'hide': {
        const { rows: review } = await sql.query<{ id: string }>(
          `SELECT id::text FROM enrichments WHERE person_id = $1 AND review_state = 'to_review'`,
          [person.id],
        );
        const [target] = review;
        if (target !== undefined) await must('POST', `${projectBase}/enrichments/${target.id}/${action.kind}`, cookie);
        break;
      }
    }
  }
}

async function worldSessions(root: string): Promise<Map<string, string>> {
  const sessions = new Map<string, string>();
  for (const member of world.members) {
    await chain
      .pool('superuser')
      .query(`INSERT INTO members (email, role, locale) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING`, [
        member.email,
        member.role,
        member.locale,
      ]);
    sessions.set(member.key, await logIn(api, member.email));
  }
  if (sessions.size === 0) sessions.set('owner', root);
  return sessions;
}

afterAll(async () => {
  await agent?.close();
  await worker?.close();
  await api?.close();
  await fake?.close();
  await Promise.all([direct?.drop(), chain?.drop()]);
});

/** The snapshot of a lock as the decider reads it: the configuration of its version and the profiles of its `decider_context` (#133). */
function snapshotOf(instructions: GetInstructionsOutput, context: DeciderContext) {
  return {
    facts: worldConfig(world, instructions.config_version === 2 ? 2 : 1).facts,
    profiles: context.profiles.map((profile) => ({ id: profile.id, focus: profile.focus })),
  };
}

/**
 * The instant the writer saved the first enrichment of each person of the primary project, by `github_id`: the
 * `created_at` of its first `enrichments` row, which becomes `person_facts.enriched_at`.
 */
async function writerAnswerTimes(db: TestDatabase): Promise<Map<number, Date>> {
  const projectId = await primaryProjectIdOf(db.pool('superuser'));
  const { rows } = await db.pool('superuser').query<{ github_id: string; at: Date }>(
    `SELECT p.github_id::text, e.created_at AS at FROM people p
       JOIN enrichments e ON e.id = (SELECT min(f.id) FROM enrichments f WHERE f.person_id = p.id)
      WHERE p.project_id = $1`,
    [projectId],
  );
  return new Map(rows.map((row) => [Number(row.github_id), row.at]));
}

function firstAnswers(w: World, answeredAt: ReadonlyMap<number, Date>): Script {
  const byLogin = new Map([...worldPeople(w)].map((person) => [person.login, person]));
  return (person, instructions) => {
    const found = byLogin.get(person.person.login);
    const answer = found?.agent[0];
    if (found === undefined || answer === undefined) throw new Error(`${person.person.login} is not in the world`);
    // A person the writer did not enrich is answered at enrichTo, the instant of its lock.
    api.clock.set(answeredAt.get(found.githubId) ?? w.timeline.enrichTo);
    if (answer.kind === 'skip') return { skip: answer.reason };
    const employer = found.intent.employer === null ? null : (w.employers[found.intent.employer] ?? null);
    const save = answer.kind === 'save' ? answer : { kind: 'save' as const, motive: null, model: '' };
    const dossier = renderDossier(found, employer, save);
    if (answer.kind === 'refuse') {
      return {
        dossier,
        attempts: 3,
        payload: (_view, context) => {
          const { summary: _summary, ...payload } = renderPayload(
            found,
            employer,
            save,
            snapshotOf(instructions, context),
          );
          return payload;
        },
      };
    }
    return {
      dossier,
      payload: (_view, context) => renderPayload(found, employer, answer, snapshotOf(instructions, context)),
      model: answer.model,
    };
  };
}

function domainOf(w: World): number[] {
  const primary = w.projects.find((project) => project.primary) ?? w.projects[0];
  if (primary === undefined) return [];
  const domain: number[] = [];
  for (const person of worldProjectPeople(w, primary)) {
    const special = person.intent.special;
    const [answer] = person.agent;
    const present = person.goneAt === null && person.ownStars.some((star) => star.removedAt === null);
    if (special === null || ![...SERVED_SPECIALS].some((name) => name === special) || !present) continue;
    if (person.agent.length !== 1 || answer?.kind !== 'save') continue;
    if (answer.motive !== null && special !== 'review_validated') continue;
    domain.push(person.githubId);
  }
  return domain.sort((a, b) => a - b);
}

function suspectAtRead(person: WorldPerson): boolean {
  const profile = person.profileChange?.after ?? person.profile;
  const star = person.ownStars.find((candidate) => candidate.removedAt === null);
  if (star === undefined) return true;
  return suspectOf({
    githubCreatedAt: profile.githubCreatedAt,
    followers: profile.followers,
    publicRepos: profile.publicRepos,
    firstStarredAt: star.starredAt,
  }).suspect;
}

async function primaryProjectIdOf(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ id: number }>('SELECT id FROM projects WHERE slug = $1', [primarySlug]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`missing project ${primarySlug}`);
  return id;
}

async function firstCurrents(db: TestDatabase): Promise<Map<number, boolean>> {
  const projectId = await primaryProjectIdOf(db.pool('superuser'));
  const { rows } = await db.pool('superuser').query<{ github_id: string; first: boolean }>(
    `SELECT p.github_id::text, p.current_enrichment_id = (SELECT min(e.id) FROM enrichments e WHERE e.person_id = p.id) AS first
       FROM people p WHERE p.project_id = $1 AND p.current_enrichment_id IS NOT NULL`,
    [projectId],
  );
  return new Map(rows.map((row) => [Number(row.github_id), row.first]));
}

async function personOf(pool: pg.Pool, projectId: number, githubId: number) {
  const one = async (query: string) => (await pool.query(query, [projectId, githubId])).rows;
  return {
    facts: await one(`SELECT f.employer_key, f.employer_name, f.facts, f.company_facts_pending, f.config_version
      FROM person_facts f JOIN people p ON p.id = f.person_id WHERE p.project_id = $1 AND p.github_id = $2`),
    values:
      await one(`SELECT v.fact_key, v.fact_type, v.scope, v.value_norm, v.value_display, v.position, v.employer_key
      FROM person_fact_values v JOIN people p ON p.id = v.person_id WHERE p.project_id = $1 AND p.github_id = $2 ORDER BY v.fact_key, v.value_norm`),
    scores:
      await one(`SELECT t.current_name AS profile, s.profile_version, s.level, s.effective_level, s.effective_source, s.reason
      FROM person_profile_scores s JOIN people p ON p.id = s.person_id JOIN target_profiles t ON t.id = s.profile_id
      WHERE p.project_id = $1 AND p.github_id = $2 ORDER BY t.current_name`),
    emails: await one(`SELECT e.email_norm, e.from_github, e.crawl_source_url, e.removed_at IS NOT NULL AS removed
      FROM person_emails e JOIN people p ON p.id = e.person_id WHERE p.project_id = $1 AND p.github_id = $2 ORDER BY e.email_norm`),
    dossier: await one(`SELECT e.crawl_dossier FROM enrichments e JOIN people p ON p.current_enrichment_id = e.id
      WHERE p.project_id = $1 AND p.github_id = $2`),
    notes:
      await one(`SELECT n.body, m.email AS author, n.updated_at FROM person_notes n JOIN people p ON p.id = n.person_id
      LEFT JOIN members m ON m.id = n.updated_by WHERE p.project_id = $1 AND p.github_id = $2`),
    suspect: await one(
      'SELECT suspect_override, suspect_effective FROM people WHERE project_id = $1 AND github_id = $2',
    ),
    overrides: (await one('SELECT overrides FROM people WHERE project_id = $1 AND github_id = $2')).map((row) =>
      corrections(row.overrides as Record<string, unknown>, pool),
    ),
    events: await one(`SELECT v.kind, m.email AS actor, v.at,
        CASE WHEN v.detail ? 'field' THEN regexp_replace(v.detail->>'field', '^profiles\\..*$', 'profiles') END AS field
      FROM person_events v JOIN people p ON p.id = v.person_id LEFT JOIN members m ON m.id = v.actor
      WHERE p.project_id = $1 AND p.github_id = $2
        AND v.kind IN ('overridden', 'override_removed', 'suspect_marked', 'email_removed', 'validated', 'hidden', 'relaunched')
      ORDER BY v.at, v.kind`),
  };
}

const namesOf = new Map<pg.Pool, { members: Map<number, string>; profiles: Map<string, string> }>();

function corrections(overrides: Record<string, unknown>, pool: pg.Pool): Record<string, unknown> {
  const names = namesOf.get(pool);
  if (names === undefined) throw new Error('the names of the base are not read');
  const author = (entry: unknown) =>
    typeof entry === 'object' && entry !== null && 'by' in entry
      ? { ...entry, by: names.members.get(Number(entry.by)) ?? `unknown ${String(entry.by)}` }
      : entry;
  return Object.fromEntries(
    Object.entries(overrides).map(([key, entry]) => [
      key.startsWith('profiles.') ? `profiles.${names.profiles.get(key.slice('profiles.'.length))}` : key,
      Array.isArray(entry) ? entry.map(author) : author(entry),
    ]),
  );
}

async function readNames(pool: pg.Pool, projectId: number): Promise<void> {
  const { rows: members } = await pool.query<{ id: number; email: string }>('SELECT id, email FROM members');
  const { rows: profiles } = await pool.query<{ id: number; name: string }>(
    'SELECT id, current_name AS name FROM target_profiles WHERE project_id = $1',
    [projectId],
  );
  namesOf.set(pool, {
    members: new Map(members.map((row) => [row.id, row.email])),
    profiles: new Map(profiles.map((row) => [String(row.id), row.name])),
  });
}

async function starsOf(pool: pg.Pool, projectId: number, githubId: number) {
  const { rows } = await pool.query<{ repo: string; starred_at: Date }>(
    `SELECT g.github_id::text AS repo, s.starred_at FROM audience_stars s JOIN github_repos g ON g.id = s.repo_id
      JOIN people p ON p.id = s.person_id WHERE p.project_id = $1 AND p.github_id = $2 ORDER BY g.github_id`,
    [projectId, githubId],
  );
  return rows.map((row) => `${row.repo}@${row.starred_at.toISOString()}`);
}

describe('the same world by the writer and by the real chain (T23.8)', () => {
  it('T23.8 each person of the domain fixed by the world has, on both sides, the first answer of the world current and the same person_facts, person_fact_values, person_profile_scores, person_emails and crawl_dossier, the corrections of the team included; the same audience_stars', async () => {
    const primary = world.projects.find((project) => project.primary) ?? world.projects[0];
    if (primary === undefined) throw new Error('missing primary project');
    const directProjectId = await primaryProjectIdOf(direct.pool('superuser'));
    const chainProjectId = await primaryProjectIdOf(chain.pool('superuser'));
    const domain = domainOf(world);
    expect(domain.length).toBeGreaterThanOrEqual(10);
    await readNames(direct.pool('superuser'), directProjectId);
    await readNames(chain.pool('superuser'), chainProjectId);
    const left = await firstCurrents(direct);
    const right = await firstCurrents(chain);
    for (const githubId of domain) {
      expect([left.get(githubId), right.get(githubId)], `person ${githubId}: its first answer current`).toEqual([
        true,
        true,
      ]);
      expect(await personOf(chain.pool('superuser'), chainProjectId, githubId), `person ${githubId}`).toEqual(
        await personOf(direct.pool('superuser'), directProjectId, githubId),
      );
    }
    const corrected = new Set(peopleTeamPlan(world).map((action) => action.githubId));
    expect(domain.filter((githubId) => corrected.has(githubId)).length).toBeGreaterThan(0);

    let lists = 0;
    for (const person of worldProjectPeople(world, primary)) {
      if (person.starredList.state !== 'complete' && person.starredList.state !== 'capped') continue;
      if (person.goneAt !== null || !person.ownStars.some((star) => star.removedAt === null)) continue;
      if (
        corrected.has(person.githubId) &&
        peopleTeamPlan(world).some((a) => a.kind === 'exclude' && a.githubId === person.githubId)
      )
        continue;
      if (suspectAtRead(person)) continue;
      const expected = person.starredList.stars
        .map((star) => `${star.repoGithubId}@${star.starredAt.toISOString()}`)
        .sort((a, b) => Number(a.split('@')[0]) - Number(b.split('@')[0]));
      expect(
        await starsOf(chain.pool('superuser'), chainProjectId, person.githubId),
        `chain stars of ${person.githubId}`,
      ).toEqual(expected);
      expect(
        await starsOf(direct.pool('superuser'), directProjectId, person.githubId),
        `direct stars of ${person.githubId}`,
      ).toEqual(expected);
      lists += 1;
    }
    expect(lists).toBeGreaterThan(10);
  });

  it('T23.8 the refusals of the world pass by the validation of save_enrichment on both sides: the person in error', async () => {
    const refused = [...worldPeople(world)].find((person) => person.intent.special === 'error_refused');
    if (refused === undefined) throw new Error('no error_refused');
    const stateOf = async (db: TestDatabase) => {
      const projectId = await primaryProjectIdOf(db.pool('superuser'));
      return (
        await db.pool('superuser').query<{ enrich_state: string; refusals: number; status: string }>(
          `SELECT p.enrich_state, l.refusals, l.status FROM people p JOIN locks l ON l.person_id = p.id
              WHERE p.project_id = $1 AND p.github_id = $2`,
          [projectId, refused.githubId],
        )
      ).rows;
    };
    expect(await stateOf(chain)).toEqual([{ enrich_state: 'error', refusals: 3, status: 'failed' }]);
    expect(await stateOf(direct)).toEqual(await stateOf(chain));
  });

  it('T23.8 10 companies whose people are all in the domain, in the same state, have the same row on both sides, by key', async () => {
    const domain = new Set(domainOf(world));
    const directProjectId = await primaryProjectIdOf(direct.pool('superuser'));
    const chainProjectId = await primaryProjectIdOf(chain.pool('superuser'));
    const members = async (db: TestDatabase, projectId: number) => {
      const { rows } = await db.pool('superuser').query<{ key: string; github_id: string; state: string }>(
        `SELECT f.employer_key AS key, p.github_id::text, p.enrich_state AS state FROM person_facts f
          JOIN people p ON p.id = f.person_id WHERE p.project_id = $1 AND f.employer_key IS NOT NULL`,
        [projectId],
      );
      const byKey = new Map<string, Map<number, string>>();
      for (const row of rows)
        byKey.set(row.key, (byKey.get(row.key) ?? new Map()).set(Number(row.github_id), row.state));
      return byKey;
    };
    const leftMembers = await members(direct, directProjectId);
    const rightMembers = await members(chain, chainProjectId);
    const company = async (db: TestDatabase, projectId: number, key: string) =>
      (
        await db.pool('superuser').query(
          `SELECT name, facts, person_count, enriched_count,
              (SELECT jsonb_object_agg(t.current_name, s.value) FROM jsonb_each(c.profile_scores) s
                 JOIN target_profiles t ON t.id = s.key::int) AS scores
            FROM companies c WHERE c.project_id = $1 AND c.key = $2`,
          [projectId, key],
        )
      ).rows;
    let compared = 0;
    for (const [key, ids] of leftMembers) {
      const others = rightMembers.get(key);
      const same =
        others !== undefined &&
        others.size === ids.size &&
        [...ids].every(([id, state]) => domain.has(id) && others.get(id) === state);
      if (!same) continue;
      const theirs = await company(chain, chainProjectId, key);
      const ours = await company(direct, directProjectId, key);
      expect([theirs.length, ours.length], `${key}: one row on each side`).toEqual([1, 1]);
      expect(theirs, key).toEqual(ours);
      compared += 1;
    }
    expect(compared).toBeGreaterThanOrEqual(10);
  });

  it('T23.8 (#99) the suspicion (E16) and the exclusions (E20, with counted and window_starred_at) of the team, replayed by the routes, give the same people, suspects and excluded on both sides, and their cascades leave no row', async () => {
    const plan = peopleTeamPlan(world);
    const suspects = plan.flatMap((action) =>
      action.kind === 'suspect' ? [{ githubId: action.githubId, value: action.value }] : [],
    );
    const excluded = plan.flatMap((action) => (action.kind === 'exclude' ? [action.githubId] : []));
    expect(suspects.length).toBeGreaterThan(0);
    expect(excluded.length).toBe(3);
    const directExclusions: Array<{ githubId: number; counted: boolean; windowStarredAt: string | null }> = [];
    const chainExclusions: Array<{ githubId: number; counted: boolean; windowStarredAt: string | null }> = [];
    for (const db of [direct, chain]) {
      const sql = db.pool('superuser');
      const projectId = await primaryProjectIdOf(sql);
      const { rows: marked } = await sql.query<{ github_id: string; suspect_override: boolean | null; events: number }>(
        `SELECT p.github_id::text, p.suspect_override,
            (SELECT count(*)::int FROM person_events v WHERE v.person_id = p.id AND v.kind = 'suspect_marked') AS events
           FROM people p WHERE p.project_id = $1 AND p.github_id = ANY($2::bigint[]) ORDER BY p.github_id`,
        [projectId, suspects.map((item) => item.githubId)],
      );
      expect(
        marked.map((row) => [Number(row.github_id), row.suspect_override, row.events > 0]),
        `suspects of ${db === direct ? 'the writer' : 'the chain'}`,
      ).toEqual([...suspects].sort((a, b) => a.githubId - b.githubId).map((item) => [item.githubId, item.value, true]));
      const { rows: gone } = await sql.query<{
        github_id: string;
        counted: boolean;
        window_starred_at: Date | null;
      }>(
        'SELECT github_id::text, counted, window_starred_at FROM excluded_people WHERE project_id = $1 ORDER BY github_id',
        [projectId],
      );
      expect(gone.map((row) => Number(row.github_id))).toEqual([...excluded].sort((a, b) => a - b));
      const target = db === direct ? directExclusions : chainExclusions;
      for (const row of gone) {
        target.push({
          githubId: Number(row.github_id),
          counted: row.counted,
          windowStarredAt: row.window_starred_at?.toISOString() ?? null,
        });
      }
      const { rows: left } = await sql.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM people WHERE project_id = $1 AND github_id = ANY($2::bigint[]))::int
              + (SELECT count(*) FROM person_facts f WHERE NOT EXISTS (SELECT 1 FROM people p WHERE p.id = f.person_id))::int
              + (SELECT count(*) FROM stars s WHERE NOT EXISTS (SELECT 1 FROM people p WHERE p.id = s.person_id))::int
              + (SELECT count(*) FROM audience_stars s WHERE NOT EXISTS (SELECT 1 FROM people p WHERE p.id = s.person_id))::int
              + (SELECT count(*) FROM enrichments e WHERE NOT EXISTS (SELECT 1 FROM people p WHERE p.id = e.person_id))::int
              + (SELECT count(*) FROM person_events e WHERE NOT EXISTS (SELECT 1 FROM people p WHERE p.id = e.person_id))::int
              AS n`,
        [projectId, excluded],
      );
      expect(left).toEqual([{ n: 0 }]);
    }
    expect(chainExclusions.map((row) => [row.githubId, row.windowStarredAt])).toEqual(
      directExclusions.map((row) => [row.githubId, row.windowStarredAt]),
    );
  });
});
