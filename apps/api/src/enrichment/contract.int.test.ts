import { createHash } from 'node:crypto';
import { createDb } from '@gitaudience/db';
import { storedTokenHash } from '@gitaudience/db/auth/read';
import { shareProject } from '@gitaudience/db/enrichment/write';
import { applyPersonEvent, type PersonEventInput, writeLastCompareStarredAt } from '@gitaudience/db/lifecycle/write';
import { nextPeopleOutputSchema, renderAgentInstructions } from '@gitaudience/shared';
import {
  ensureDefaultProjectId,
  makeAudienceStar,
  makeCompareRepo,
  makeEnrichment,
  makeGithubRepo,
  makePerson,
  makeProject,
} from '@test/factories/index.js';
import { minimalDossier, minimalPayload } from '@test/fake-agent/agent.js';
import { TEST_ROOT_EMAIL } from '@test/support/api.js';
import { publishV1, testConfig, testDraftProfiles } from '@test/support/config.js';
import { type EnrichmentTest, enrichOne, startEnrichmentTest } from '@test/support/enrichment.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EnrichmentService } from './enrichment.service.js';

/**
 * Fiche 14 (v16 step 4), the contract of the main agent through /mcp (client
 * of the MCP SDK against the application): `get_instructions`,
 * `next_people` with its snapshot and capabilities, `get_person`, the old
 * contract, the queue.
 */

const MINUTE = 60_000;
const DAY = 86_400_000;

let t: EnrichmentTest;
beforeAll(async () => {
  t = await startEnrichmentTest();
});
afterAll(async () => t.close());
beforeEach(async () => t.reset());

const superuser = () => t.db.pool('superuser');

async function lockRows() {
  const { rows } = await superuser().query<{
    person_id: number;
    lock_id: string;
    token_id: number;
    status: string;
    config_version: number | null;
    profile_versions: Record<string, number>;
    crawl_capability_hash: Buffer;
    decide_capability_hash: Buffer;
    tools_seen: number;
    refusals: number;
    expires_at: Date;
  }>('SELECT * FROM locks ORDER BY person_id');
  return rows;
}

/** The active target profiles of the default project, at their current version. */
async function activeProfiles(): Promise<Array<{ id: number; version: number; name: string }>> {
  const { rows } = await superuser().query<{ id: number; version: number; name: string }>(
    `SELECT id, current_version AS version, current_name AS name FROM target_profiles
     WHERE project_id = $1 AND archived_at IS NULL ORDER BY id`,
    [t.projectId],
  );
  return rows;
}

async function tokenIdOf(token: string): Promise<number> {
  const hash = storedTokenHash(token);
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM api_tokens WHERE hash = $1', [hash]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('unknown token');
  return id;
}

function first<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined) throw new Error('empty');
  return item;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest();

async function ownerId(): Promise<number> {
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [
    TEST_ROOT_EMAIL,
  ]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('no owner');
  return id;
}

/** An event of the table applied as its caller does (E10 by the sync, E14 by an owner), at `now`. */
async function event(personId: number, input: PersonEventInput, now: Date): Promise<void> {
  const projectId = await ensureDefaultProjectId(t.writer);
  await t.writer.transaction((tx) =>
    applyPersonEvent(tx, new RecordingJobSink(), { projectId, personId, event: input, now }),
  );
}

describe('T14.13 get_instructions', () => {
  it('T14.13 without a published configuration: no_published_config; with one, the sub-agents as entered and the mcp_server_name of the instance', async () => {
    await t.reset({ publish: false });
    const agent = await t.agent(await t.token());
    const before = await agent.call('get_instructions');
    expect([before.isError, before.value.code]).toEqual([true, 'no_published_config']);

    await publishV1(t.api, t.owner, superuser());
    await superuser().query(`UPDATE projects SET mcp_server_name = 'ga-prod' WHERE slug = $1`, [t.slug]);
    const instructions = await agent.instructions();
    expect(instructions.subagents).toEqual(testConfig().subagents);
    expect(instructions.mcp_server_name).toBe('ga-prod');
  });

  it('T14.13 a project deleted after the token was authenticated answers not_found, never no_published_config (whose message sends to step 6)', async () => {
    const service = t.api.app.get(EnrichmentService);
    const { rows } = await superuser().query<{ id: number }>('SELECT coalesce(max(id), 0) + 1000 AS id FROM projects');
    const missing = Number(rows[0]?.id);
    await expect(service.instructions({ tokenId: 1, projectId: missing, scope: 'agent' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('T14.25 get_instructions: the contract v17 (#106 to #108, #133)', () => {
  it('T14.25 gives the revisions, the sub-agents, the server name, the required tools and the orchestration; no instructions of a sub-agent (#133)', async () => {
    const agent = await t.agent(await t.token());
    const answer = await agent.ok('get_instructions');
    const instructions = await agent.instructions();
    const { rows } = await superuser().query<{
      config_version: number;
      profiles_revision: number;
      mcp_server_name: string;
    }>('SELECT config_version, profiles_revision, mcp_server_name FROM projects WHERE slug = $1', [t.slug]);
    const serverName = rows[0]?.mcp_server_name ?? 'gitaudience';
    expect(instructions.config_version).toBe(rows[0]?.config_version);
    expect(instructions.profiles_revision).toBe(rows[0]?.profiles_revision);
    expect(instructions.mcp_server_name).toBe(serverName);
    expect(instructions.subagents).toEqual(testConfig().subagents);
    expect(instructions.required_tools).toEqual({
      crawler: [`mcp__${serverName}__get_person`, `mcp__${serverName}__save_dossier`],
      decider: [`mcp__${serverName}__get_dossier`],
    });
    expect(instructions.orchestration_instructions).toBe(
      renderAgentInstructions({ mcpServerName: serverName, projectSlug: t.slug }),
    );
    // Each sub-agent reads its own instructions from its tool (#133): none here.
    expect(Object.keys(answer).sort()).toEqual([
      'config_version',
      'limit',
      'mcp_server_name',
      'orchestration_instructions',
      'profiles_revision',
      'project_slug',
      'repo_full_name',
      'required_tools',
      'subagents',
    ]);
    const flat = instructions.orchestration_instructions.replace(/\s+/g, ' ');
    expect(flat).toContain(`is named \`${serverName}\` in their MCP client configuration`);
    expect(flat).toContain('without asking the user');
    expect(flat).toContain('`skip_person` counts the person as processed');
    expect(flat).toContain('Pass every text you give a sub-agent exactly as a tool or a sub-agent gave it');
  });
});

describe('T14.29 the snapshot and instructions_outdated (#107, #108)', () => {
  it('T14.29 a config_version, a profiles_revision or a mcp_server_name that is no longer current: instructions_outdated, no lock', async () => {
    await t.people(2);
    const agent = await t.agent(await t.token());
    const instructions = await agent.instructions();
    const base = {
      n: 2,
      config_version: instructions.config_version,
      profiles_revision: instructions.profiles_revision,
      mcp_server_name: instructions.mcp_server_name,
    };
    for (const stale of [
      { config_version: instructions.config_version + 1 },
      { profiles_revision: instructions.profiles_revision + 1 },
      { mcp_server_name: 'other-name' },
    ]) {
      const answer = await agent.call('next_people', { ...base, ...stale });
      expect([answer.isError, answer.value.code]).toEqual([true, 'instructions_outdated']);
    }
    expect(await lockRows()).toEqual([]);
  });

  it('T14.29 with the current values, each lock carries locks.config_version and profile_versions = { id: version } of the active profiles ({} without one), and next_people serves them with the lock (#133)', async () => {
    await t.people(2);
    const agent = await t.agent(await t.token());
    const instructions = await agent.instructions();
    const served = first(await agent.next(1, instructions));
    const active = await activeProfiles();
    const expected = Object.fromEntries(active.map((profile) => [String(profile.id), profile.version]));
    expect(Object.keys(expected)).toHaveLength(2);
    const [lock] = await lockRows();
    expect([lock?.config_version, lock?.profile_versions]).toEqual([instructions.config_version, expected]);
    expect(served.profile_versions).toEqual(expected);

    for (const profile of active) {
      const archived = await t.api.request('POST', `/api/projects/${t.slug}/config/profiles/${profile.id}/archive`, {
        cookie: t.owner,
      });
      expect(archived.status).toBe(200);
    }
    expect(await activeProfiles()).toEqual([]);
    const without = await agent.instructions();
    const servedWithout = first(await agent.next(1, without));
    expect(servedWithout.profile_versions).toEqual({});
    const locks = await lockRows();
    expect(locks).toHaveLength(2);
    expect(locks.map((row) => row.profile_versions)).toEqual(expect.arrayContaining([expected, {}]));
  });

  it('T14.29 a publication of a profile launched during next_people waits for the end of its transaction (FOR SHARE)', async () => {
    const instructions = await (await t.agent(await t.token())).instructions();
    const profile = first(await activeProfiles());
    const client = await t.db.pool('api').connect();
    try {
      await client.query('BEGIN');
      const projectId = await ensureDefaultProjectId(t.writer);
      // The transaction of next_people holds projects FOR SHARE.
      const shared = await shareProject(createDb(client), projectId);
      expect(shared?.profilesRevision).toBe(instructions.profiles_revision);
      const update = t.api.request('PUT', `/api/projects/${t.slug}/config/profiles/${profile.id}`, {
        cookie: t.owner,
        body: { name: profile.name, description: 'Changed during next_people.', focus: testDraftProfiles()[0]?.focus },
      });
      await waitingOnALock(1);
      const { rows } = await superuser().query<{ profiles_revision: number }>(
        'SELECT profiles_revision FROM projects WHERE slug = $1',
        [t.slug],
      );
      expect(rows[0]?.profiles_revision).toBe(instructions.profiles_revision);
      await client.query('COMMIT');
      expect((await update).status).toBe(200);
    } finally {
      client.release();
    }
  });
});

/** Waits until `count` backends of this database wait on a lock. */
async function waitingOnALock(count: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { rows } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('no backend waits on a lock');
}

describe('T16.33 next_people after the publication of an import (#146)', () => {
  async function rest(method: string, path: string, body?: unknown) {
    const response = await t.api.request(method, `/api/projects/${t.slug}${path}`, {
      cookie: t.owner,
      ...(body === undefined ? {} : { body }),
    });
    const text = await response.text();
    return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
  }

  async function importAndPublish(data: unknown): Promise<void> {
    const state = await rest('GET', '/config');
    const imported = await rest('POST', '/config/draft/import', {
      draft_revision: state.body.draftRevision,
      data,
    });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    const published = await rest('POST', '/config/publish', { draft_revision: imported.body.draftRevision });
    expect(published.status, JSON.stringify(published.body)).toBe(201);
  }

  it('T16.33 only compare repositories and highlighted reports changed: the agent goes on with the same values; a profile changed: instructions_outdated, never config_outdated', async () => {
    await t.people(2);
    const agent = await t.agent(await t.token());
    const instructions = await agent.instructions();
    const base = {
      n: 1,
      config_version: instructions.config_version,
      profiles_revision: instructions.profiles_revision,
      mcp_server_name: instructions.mcp_server_name,
    };
    await importAndPublish({ compare_repos: ['rival/new'], highlighted_reports: ['overlap'] });
    const going = await agent.call('next_people', base);
    expect(going.isError).toBe(false);

    const [founders, agencies] = testDraftProfiles();
    if (founders === undefined || agencies === undefined) throw new Error('two profiles expected');
    await importAndPublish({ profiles: [{ ...founders, description: 'Changed by an import.' }, agencies] });
    const outdated = await agent.call('next_people', base);
    expect([outdated.isError, outdated.value.code]).toEqual([true, 'instructions_outdated']);
    const fresh = await agent.instructions();
    expect([fresh.config_version, fresh.profiles_revision]).toEqual([
      instructions.config_version,
      instructions.profiles_revision + 1,
    ]);
  });
});

describe('T14.27 next_people without a published configuration (v16)', () => {
  it('T14.27 with revisions: instructions_outdated; without revisions: contract_changed; no lock either way', async () => {
    await t.reset({ publish: false });
    await t.people(2);
    const agent = await t.agent(await t.token());
    const withRevisions = await agent.call('next_people', {
      n: 2,
      config_version: 1,
      profiles_revision: 0,
      mcp_server_name: 'gitaudience',
    });
    expect(withRevisions.value.code).toBe('instructions_outdated');
    const old = await agent.call('next_people', { n: 2 });
    expect(old.value.code).toBe('contract_changed');
    expect(await lockRows()).toEqual([]);
  });
});

describe('T14.33 the old clients (#108)', () => {
  it('T14.33 next_people without the revisions, get_person without capability, save_enrichment without profile_versions: contract_changed even with another invalid field, nothing written', async () => {
    const [person] = await t.people(1);
    const agent = await t.agent(await t.token());
    const instructions = await agent.instructions();
    const lock = first(await agent.next(1, instructions));
    const before = await lockRows();
    const calls: Array<[string, Record<string, unknown>]> = [
      ['next_people', { n: 99 }],
      ['get_person', { lock_id: 'not-a-uuid' }],
      ['save_enrichment', { lock_id: lock.lock_id, config_version: 'x', payload: {} }],
    ];
    for (const [tool, args] of calls) {
      const answer = await agent.call(tool, args);
      expect([tool, answer.isError, answer.value.code]).toEqual([tool, true, 'contract_changed']);
    }
    expect(await lockRows()).toEqual(before);
    const { rows } = await superuser().query('SELECT count(*)::int AS n FROM enrichments');
    expect(rows[0]).toEqual({ n: 0 });
    expect(person).toBeDefined();
    // get_instructions has no parameter and gives the contract v16.
    expect((await agent.instructions()).required_tools.crawler).toHaveLength(2);
  });
});

describe('T14.28 the capabilities (#108)', () => {
  it('T14.28 two capabilities per lock, distinct between locks and between them; only their sha256 is kept', async () => {
    await t.people(3);
    const agent = await t.agent(await t.token());
    const locks = await agent.next(3, await agent.instructions());
    const capabilities = locks.flatMap((lock) => [lock.crawl_capability, lock.decide_capability]);
    expect(new Set(capabilities).size).toBe(6);
    for (const capability of capabilities) expect(capability).toMatch(/^[A-Za-z0-9_-]{20,200}$/);
    const rows = await lockRows();
    for (const lock of locks) {
      const row = rows.find((candidate) => candidate.lock_id === lock.lock_id);
      expect(row?.crawl_capability_hash).toEqual(sha256(lock.crawl_capability));
      expect(row?.decide_capability_hash).toEqual(sha256(lock.decide_capability));
      expect(row?.crawl_capability_hash.length).toBe(32);
    }
    const { rows: dump } = await superuser().query(`SELECT string_agg(l::text, ' ') AS text FROM locks l`);
    for (const capability of capabilities) expect(String(dump[0]?.text)).not.toContain(capability);
  });

  it('T14.28 the decide capability for get_person or save_dossier, the crawl capability for get_dossier, a capability of another lock: capability_invalid, nothing written', async () => {
    await t.people(2);
    const agent = await t.agent(await t.token());
    const [a, b] = await agent.next(2, await agent.instructions());
    if (a === undefined || b === undefined) throw new Error('two locks');
    const person = await agent.person(a);
    await superuser().query('UPDATE locks SET tools_seen = 0');
    const dossier = minimalDossier(person);
    const refused = [
      await agent.call('get_person', { lock_id: a.lock_id, crawl_capability: a.decide_capability }),
      await agent.call('save_dossier', {
        lock_id: a.lock_id,
        crawl_capability: a.decide_capability,
        crawl_dossier: dossier,
      }),
      await agent.call('get_dossier', { lock_id: a.lock_id, decide_capability: a.crawl_capability }),
      await agent.call('get_person', { lock_id: a.lock_id, crawl_capability: b.crawl_capability }),
      await agent.call('get_dossier', { lock_id: a.lock_id, decide_capability: b.decide_capability }),
    ];
    expect(refused.map((answer) => answer.value.code)).toEqual(Array(5).fill('capability_invalid'));
    expect((await lockRows()).map((row) => row.tools_seen)).toEqual([0, 0]);
    const { rows } = await superuser().query('SELECT count(*)::int AS n FROM lock_dossiers');
    expect(rows[0]).toEqual({ n: 0 });
  });

  it('T14.28 the controls of the lock come before the capability: an expired lock with a wrong capability is lock_expired; a lock taken again gives new capabilities, the old ones are refused', async () => {
    await t.people(1);
    const agent = await t.agent(await t.token());
    const instructions = await agent.instructions();
    const old = first(await agent.next(1, instructions));
    t.api.clock.advance(31 * MINUTE);
    const expired = await agent.call('get_person', { lock_id: old.lock_id, crawl_capability: old.decide_capability });
    expect(expired.value.code).toBe('lock_expired');
    const again = first(await agent.next(1, instructions));
    expect(again.lock_id).not.toBe(old.lock_id);
    expect([again.crawl_capability, again.decide_capability]).not.toContain(old.crawl_capability);
    const oldLock = await agent.call('get_person', { lock_id: old.lock_id, crawl_capability: old.crawl_capability });
    expect(oldLock.value.code).toBe('lock_not_found');
    const oldCapability = await agent.call('get_person', {
      lock_id: again.lock_id,
      crawl_capability: old.crawl_capability,
    });
    expect(oldCapability.value.code).toBe('capability_invalid');
    expect((await agent.person(again)).person.login).toBe(again.login);
  });

  it('T14.28 a capability outside the base64url pattern of 20 to 200 characters is refused by validation', async () => {
    await t.people(1);
    const agent = await t.agent(await t.token());
    const lock = first(await agent.next(1, await agent.instructions()));
    for (const capability of ['short', 'x'.repeat(201), `${'a'.repeat(30)}+/=`]) {
      const answer = await agent.call('get_person', { lock_id: lock.lock_id, crawl_capability: capability });
      expect(answer.value.code).toBe('validation');
    }
  });
});

describe('T14.22 get_person (GetPersonOutput)', () => {
  it('T14.22 gives orgs (empty kept empty), repos (null until read, #144), github_url, the README link, links, the comparison stars with their dates and computed; no email field and no data of an enrichment', async () => {
    const now = t.api.clock.now();
    const [lena, kai] = await t.people(2, (n) =>
      n === 0
        ? {
            login: 'lena-k',
            name: 'Lena K',
            bio: 'Backend.',
            company: '@acme',
            blog: 'lena.example',
            twitter: 'lenak',
            location: 'Lyon, France',
            countryCode: 'FR',
            orgs: ['acme-dev'],
            email: 'lena@acme.example',
            followers: 12,
            publicRepos: 4,
          }
        : { login: 'kai', orgs: [] },
    );
    if (lena === undefined || kai === undefined) throw new Error('two people');
    // The stars read in the starred lists (compare_stars, model §2.4): on rival/tool, followed in mode compare.
    const rival = await makeGithubRepo(t.writer, { fullName: 'rival/tool' });
    const product = await makeGithubRepo(t.writer, { fullName: 'me/product' });
    await makeCompareRepo(t.writer, { projectId: lena.projectId, fullName: 'rival/tool', githubRepoId: rival.id });
    await makeProject(t.writer, { repoFullName: 'me/product', githubRepoId: product.id });
    const lenaStar = new Date(now.getTime() - 30 * DAY);
    await makeAudienceStar(t.writer, { repoId: rival.id, personId: lena.id, starredAt: lenaStar });
    await makeAudienceStar(t.writer, { repoId: product.id, personId: lena.id, starredAt: now });
    await makeAudienceStar(t.writer, {
      repoId: rival.id,
      personId: kai.id,
      starredAt: new Date(now.getTime() - 40 * DAY),
    });
    await superuser().query(`UPDATE person_facts SET last_compare_starred_at = $2 WHERE person_id = $1`, [
      lena.id,
      lenaStar,
    ]);
    // Kai's last star is an instant older than 30 days.
    await superuser().query(`UPDATE person_facts SET last_compare_starred_at = $2 WHERE person_id = $1`, [
      kai.id,
      new Date(now.getTime() - 30 * DAY - 1),
    ]);
    // An enrichment of Lena: never given back by get_person.
    await makeEnrichment(t.writer, { personId: lena.id }, { now: new Date(now.getTime() - DAY) });
    await superuser().query(`UPDATE people SET enrich_state = 'pending', pending_reason = 'relaunch' WHERE id = $1`, [
      lena.id,
    ]);
    const agent = await t.agent(await t.token());
    const locks = await agent.next(2, await agent.instructions());
    const byLogin = new Map(locks.map((lock) => [lock.login, lock]));
    const lenaLock = byLogin.get('lena-k');
    const kaiLock = byLogin.get('kai');
    if (lenaLock === undefined || kaiLock === undefined) throw new Error('both served');
    const answer = await agent.call('get_person', {
      lock_id: lenaLock.lock_id,
      crawl_capability: lenaLock.crawl_capability,
    });
    const { crawler_context: crawlerContext, ...data } = answer.value;
    expect(Object.keys(answer.value)).toEqual(['lock_id', 'crawler_context', 'person', 'computed']);
    // The instructions of the crawler (#133): the facts, the alternatives and the limits; never the product.
    expect(Object.keys(crawlerContext as object)).toEqual(['facts', 'alternatives', 'limits']);
    expect(JSON.stringify(crawlerContext)).not.toContain(testConfig().project.summary);
    expect(data).toEqual({
      lock_id: lenaLock.lock_id,
      person: {
        login: 'lena-k',
        name: 'Lena K',
        bio: 'Backend.',
        company: '@acme',
        blog: 'lena.example',
        location: 'Lyon, France',
        twitter: 'lenak',
        followers: 12,
        public_repos: 4,
        github_created_at: null,
        orgs: ['acme-dev'],
        // Not read yet by people.repos (#144).
        repos: null,
        links: [
          { type: 'github', url: 'https://github.com/lena-k' },
          { type: 'website', url: 'https://lena.example' },
          { type: 'x', url: 'https://x.com/lenak' },
        ],
        readme_url: 'https://github.com/lena-k/lena-k',
        github_url: 'https://github.com/lena-k',
        comparison_stars: [{ repo: 'rival/tool', starred_at: new Date(now.getTime() - 30 * DAY).toISOString() }],
      },
      computed: {
        country_code: 'FR',
        last_alternative_star_at: new Date(now.getTime() - 30 * DAY).toISOString(),
        recent_alternative_star: true,
      },
    });
    expect(answer.text).not.toContain('lena@acme.example');
    expect(JSON.stringify(data)).not.toMatch(/employer|profile_scores|"facts"/);
    const kaiPerson = await agent.person(kaiLock);
    expect(kaiPerson.person.orgs).toEqual([]);
    // No repository kai/kai is known: the raw link is given all the same, never null.
    expect(kaiPerson.person.readme_url).toBe('https://github.com/kai/kai');
    expect(kaiPerson.computed.recent_alternative_star).toBe(false);
  });
});

describe('T14.22 the comparison stars and a hidden list (point 73, §2.4, §4.6)', () => {
  it('T14.22 the comparison stars of get_person keep the stars of a list now hidden (history, compare_stars), while last_alternative_star_at is null for a list hidden', async () => {
    const now = t.api.clock.now();
    const [lena] = await t.people(1, () => ({ login: 'lena-h' }));
    if (lena === undefined) throw new Error('one person');
    const rival = await makeGithubRepo(t.writer, { fullName: 'rival/tool' });
    await makeCompareRepo(t.writer, { projectId: lena.projectId, fullName: 'rival/tool', githubRepoId: rival.id });
    const starredAt = new Date(now.getTime() - 3 * DAY);
    await makeAudienceStar(t.writer, { repoId: rival.id, personId: lena.id, starredAt });
    await superuser().query(
      `INSERT INTO starred_reads (person_id, project_id, state) VALUES ($1, $2, 'hidden')
       ON CONFLICT (person_id) DO UPDATE SET state = 'hidden'`,
      [lena.id, lena.projectId],
    );
    await t.writer.transaction((tx) => writeLastCompareStarredAt(tx, lena.projectId, [lena.id]));
    const agent = await t.agent(await t.token());
    const lock = first(await agent.next(1, await agent.instructions()));
    const person = await agent.person(lock);
    expect(person.person.comparison_stars).toEqual([{ repo: 'rival/tool', starred_at: starredAt.toISOString() }]);
    expect(person.computed).toMatchObject({ last_alternative_star_at: null, recent_alternative_star: false });
  });
});

describe('T14.27 the controls of get_person and skip_person', () => {
  it('T14.27 get_person (with the right capability) on a lock saved, skipped or failed: lock_closed; expired: lock_expired; of another token: lock_not_found; skip_person on a saved lock: lock_closed, nothing written', async () => {
    await t.people(3);
    const agent = await t.agent(await t.token());
    const other = await t.agent(await t.token());
    const instructions = await agent.instructions();
    const [saved, skipped, failed] = await agent.next(3, instructions);
    if (saved === undefined || skipped === undefined || failed === undefined) throw new Error('three locks');
    expect((await enrichOne(agent, instructions, saved)).isError).toBe(false);
    await agent.ok('skip_person', { lock_id: skipped.lock_id, reason: 'no_public_info' });
    await superuser().query(`UPDATE locks SET status = 'failed' WHERE lock_id = $1`, [failed.lock_id]);
    for (const lock of [saved, skipped, failed]) {
      const answer = await agent.call('get_person', { lock_id: lock.lock_id, crawl_capability: lock.crawl_capability });
      expect(answer.value.code).toBe('lock_closed');
    }
    const before = await lockRows();
    const skipSaved = await agent.call('skip_person', { lock_id: saved.lock_id, reason: 'unreachable' });
    expect(skipSaved.value.code).toBe('lock_closed');
    expect(await lockRows()).toEqual(before);

    await t.people(1);
    const fresh = first(await agent.next(1, instructions));
    const foreign = await other.call('get_person', {
      lock_id: fresh.lock_id,
      crawl_capability: fresh.crawl_capability,
    });
    expect(foreign.value.code).toBe('lock_not_found');
    t.api.clock.advance(31 * MINUTE);
    const expired = await agent.call('get_person', {
      lock_id: fresh.lock_id,
      crawl_capability: fresh.crawl_capability,
    });
    expect(expired.value.code).toBe('lock_expired');
  });
});

describe('T14.12 who is served', () => {
  it('T14.12 suspects, excluded, out of the audience and gone people are never served; suspect_override = false with suspect_auto = true is served', async () => {
    const [suspect, out, gone, cleared, normal] = await t.people(
      5,
      (n) =>
        [
          { suspectAuto: true },
          { inAudience: false },
          { goneAt: new Date('2026-11-01T00:00:00.000Z') },
          { suspectAuto: true, suspectOverride: false },
          {},
        ][n],
    );
    if (!suspect || !out || !gone || !cleared || !normal) throw new Error('five people');
    // An excluded person: deleted (E20), its github_id kept in excluded_people.
    const excluded = await makePerson(t.writer, {});
    await superuser().query('DELETE FROM people WHERE id = $1', [excluded.id]);
    const agent = await t.agent(await t.token());
    const served = await agent.next(10, await agent.instructions());
    expect(served.map((lock) => lock.login).sort()).toEqual([cleared.login, normal.login].sort());
  });
});

describe('T14.3 the phase calibration (selection of next_people)', () => {
  it('T14.3 in phase calibration, only the 50 people drawn are served, by queue_rank then queue_at; once launched, the others, in the same order', async () => {
    await t.reset({ phase: 'calibration' });
    const start = t.api.clock.now().getTime() - 60 * DAY;
    const people = await t.people(60, (n) => ({ firstStarredAt: new Date(start + n * 3_600_000) }));
    // The real draw: « Refaire un tirage » before any draw is the first one (fiche 14).
    const redraw = await t.api.request('POST', `/api/projects/${t.slug}/enrichment/calibration/redraw`, {
      cookie: t.owner,
    });
    expect([redraw.status, await redraw.json()]).toEqual([200, { phase: 'calibration', drawn: 50 }]);
    const { rows } = await superuser().query<{ id: number }>('SELECT id FROM people WHERE calibration ORDER BY id');
    const drawn = new Set(rows.map((row) => row.id));
    expect(drawn.size).toBe(50);
    const inDraw = people.filter((person) => drawn.has(person.id));
    const [relaunchedFirst, relaunchedLast, changed] = inDraw;
    if (!relaunchedFirst || !relaunchedLast || !changed) throw new Error('three people drawn');
    // Two keys of the queue: queue_rank (new 0, relaunch 1, profile_changed 2), then queue_at descending.
    const now = t.api.clock.now().getTime();
    for (const person of [relaunchedFirst, relaunchedLast, changed]) {
      await makeEnrichment(t.writer, { personId: person.id }, { now: new Date(now - 3 * 3_600_000) });
    }
    await event(relaunchedFirst.id, { type: 'relaunched', actor: await ownerId() }, new Date(now - 2 * 3_600_000));
    await event(relaunchedLast.id, { type: 'relaunched', actor: await ownerId() }, new Date(now - 3_600_000));
    await superuser().query('UPDATE people SET profile_updated_at = $2 WHERE id = $1', [
      changed.id,
      new Date(now - 30 * 60_000),
    ]);
    await event(changed.id, { type: 'profile_changed', fields: ['bio'] }, new Date(now - 30 * 60_000));

    const agent = await t.agent(await t.token());
    const instructions = await agent.instructions();
    const served: string[] = [];
    for (;;) {
      const batch = await agent.next(10, instructions);
      if (batch.length === 0) break;
      served.push(...batch.map((lock) => lock.login));
    }
    const fresh = inDraw
      .filter((person) => ![relaunchedFirst, relaunchedLast, changed].includes(person))
      .sort((a, b) => b.firstStarredAt.getTime() - a.firstStarredAt.getTime() || a.id - b.id);
    expect(served).toEqual([
      ...fresh.map((person) => person.login),
      relaunchedLast.login,
      relaunchedFirst.login,
      changed.login,
    ]);
    // « Lancer sur toute l'audience »: the phase is open, the 10 others are served.
    const launched = await t.api.request('POST', `/api/projects/${t.slug}/enrichment/calibration/launch`, {
      cookie: t.owner,
    });
    expect([launched.status, await launched.json()]).toEqual([200, { phase: 'open', drawn: 0 }]);
    const others = await agent.next(10, instructions);
    expect(others.map((lock) => lock.login)).toEqual(
      people
        .filter((person) => !drawn.has(person.id))
        .sort((a, b) => b.firstStarredAt.getTime() - a.firstStarredAt.getTime() || a.id - b.id)
        .map((person) => person.login),
    );
  });
});

describe('T14.4, T14.5, T14.10 concurrency of the queue', () => {
  it('T14.4 10 clients call next_people in parallel for 60 s, each with its own token: no person with two active locks, no call fails, no duplicate enrichment', async () => {
    await t.people(300);
    const tokens: string[] = [];
    for (let n = 0; n < 10; n += 1) tokens.push(await t.token());
    const held = new Map<string, number>();
    const overlaps: string[] = [];
    const failures: string[] = [];
    const deadline = Date.now() + 60_000;
    await Promise.all(
      tokens.map(async (token, client) => {
        const agent = await t.agent(token);
        const instructions = await agent.instructions();
        while (Date.now() < deadline) {
          const answer = await agent.call('next_people', {
            n: 10,
            config_version: instructions.config_version,
            profiles_revision: instructions.profiles_revision,
            mcp_server_name: instructions.mcp_server_name,
          });
          if (answer.isError) {
            failures.push(answer.text);
            continue;
          }
          const batch = nextPeopleOutputSchema.parse(answer.value).people;
          if (batch.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            continue;
          }
          for (const lock of batch) {
            if (held.has(lock.login)) overlaps.push(lock.login);
            held.set(lock.login, client);
          }
          for (const lock of batch) {
            const saved = await enrichOne(agent, instructions, lock).catch((error: unknown) => ({
              isError: true,
              text: String(error),
            }));
            if (saved.isError) failures.push(saved.text);
            held.delete(lock.login);
          }
        }
      }),
    );
    expect(failures).toEqual([]);
    expect(overlaps).toEqual([]);
    const { rows } = await superuser().query(
      'SELECT count(*)::int AS n, count(DISTINCT person_id)::int AS persons, count(DISTINCT lock_id)::int AS locks FROM enrichments',
    );
    expect(rows[0]).toEqual({ n: 300, persons: 300, locks: 300 });
  }, 120_000);

  it('T14.5 an agent holding 10 locks at the head of the queue does not keep a second agent from getting others', async () => {
    await t.people(15);
    const first10 = await t.agent(await t.token());
    const second = await t.agent(await t.token());
    const instructions = await first10.instructions();
    expect(await first10.next(10, instructions)).toHaveLength(10);
    const others = await second.next(10, instructions);
    expect(others).toHaveLength(5);
  });

  it('T14.10 an expired lock is taken again by another agent without waiting for a cleaning job', async () => {
    await t.people(1);
    const a = await t.agent(await t.token());
    const tokenB = await t.token();
    const b = await t.agent(tokenB);
    const instructions = await a.instructions();
    const held = first(await a.next(1, instructions));
    expect(await b.next(1, instructions)).toEqual([]);
    t.api.clock.advance(30 * MINUTE);
    const taken = first(await b.next(1, instructions));
    expect(taken.login).toBe(held.login);
    expect(taken.lock_id).not.toBe(held.lock_id);
    const [row] = await lockRows();
    expect(row?.token_id).toBe(await tokenIdOf(tokenB));
  });
});

describe('the minimal payload of the fake agent', () => {
  it('is accepted as it is (the fake agent of T14.15 and T23.8)', async () => {
    await t.people(1);
    const agent = await t.agent(await t.token());
    const summary = await agent.run((person) => ({
      dossier: minimalDossier(person),
      payload: (_view, context) => minimalPayload(context),
    }));
    expect(summary.refused).toEqual([]);
    expect(summary.saved.map((saved) => saved.reviewState)).toEqual(['ok']);
  });
});
