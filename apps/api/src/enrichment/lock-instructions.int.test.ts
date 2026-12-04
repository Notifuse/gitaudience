import { MCP_RESULT_CHARS_MAX, type ServedLock } from '@gitaudience/shared';
import { makeProject, makeTargetProfile } from '@test/factories/index.js';
import { type FakeAgent, minimalDossier, minimalPayload } from '@test/fake-agent/agent.js';
import { publishV1, testConfig, testDraftProfiles } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Fiche 14 (#133): the instructions of each sub-agent come with its own tool,
 * built from the snapshot of its lock (`locks.config_version`,
 * `locks.profile_versions`), never from the last publication: `get_person`
 * gives `crawler_context`, `get_dossier` gives `decider_context` and
 * `payload_json_schema`, and `get_dossier` with `context_only` gives them
 * alone to the main agent of the fallback.
 */

const MINUTE = 60_000;
const ADDRESS = 'lena@acme.example';

let t: EnrichmentTest;
beforeAll(async () => {
  t = await startEnrichmentTest();
});
afterAll(async () => t.close());
beforeEach(async () => t.reset());

const superuser = () => t.db.pool('superuser');

function first<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined) throw new Error('empty');
  return item;
}

async function lockOf(lockId: string) {
  const { rows } = await superuser().query<{ status: string; tools_seen: number; refusals: number }>(
    'SELECT status, tools_seen, refusals FROM locks WHERE lock_id = $1',
    [lockId],
  );
  return rows[0];
}

async function served(n = 1): Promise<{ agent: FakeAgent; locks: ServedLock[] }> {
  await t.people(n);
  const agent = await t.agent(await t.token());
  return { agent, locks: await agent.next(n, await agent.instructions()) };
}

const contextOnly = (agent: FakeAgent, lock: ServedLock) =>
  agent.call('get_dossier', { lock_id: lock.lock_id, decide_capability: lock.decide_capability, context_only: true });
const personCall = (agent: FakeAgent, lock: ServedLock) =>
  agent.call('get_person', { lock_id: lock.lock_id, crawl_capability: lock.crawl_capability });

/** The active target profiles of the default project. */
async function activeProfiles(): Promise<Array<{ id: number; name: string }>> {
  const { rows } = await superuser().query<{ id: number; name: string }>(
    'SELECT id, current_name AS name FROM target_profiles WHERE project_id = $1 AND archived_at IS NULL ORDER BY id',
    [t.projectId],
  );
  return rows;
}

async function draftRevision(): Promise<number> {
  const { rows } = await superuser().query<{ config_draft_revision: number }>(
    'SELECT config_draft_revision FROM projects WHERE id = $1',
    [t.projectId],
  );
  return rows[0]?.config_draft_revision ?? 0;
}

/** Publishes a new version of the configuration, changing summary and alternatives (#151). */
async function publishNewVersion(): Promise<void> {
  const { rows } = await superuser().query<{ config: Record<string, unknown> }>(
    'SELECT c.config FROM config_versions c JOIN projects p ON p.id = c.project_id AND p.config_version = c.version WHERE p.id = $1',
    [t.projectId],
  );
  const config = rows[0]?.config ?? {};
  const draft = await t.api.request('PUT', `/api/projects/${t.slug}/config/draft`, {
    cookie: t.owner,
    body: {
      project: { summary: `${testConfig().project.summary} New.` },
      alternatives: ['Published After Lock'],
      facts: config.facts,
      instructions: config.instructions,
      subagents: config.subagents,
      draft_revision: await draftRevision(),
    },
  });
  expect(draft.status).toBe(200);
  const published = await t.api.request('POST', `/api/projects/${t.slug}/config/publish`, {
    cookie: t.owner,
    body: { draft_revision: await draftRevision() },
  });
  expect(published.status).toBe(201);
}

/** A new version of a profile, an archived profile and a new profile. */
async function changeProfiles(): Promise<{ changed: number; archived: number; created: number }> {
  const [changed, archived] = await activeProfiles();
  if (changed === undefined || archived === undefined) throw new Error('two profiles');
  const focus = first(testDraftProfiles()).focus;
  const update = await t.api.request('PUT', `/api/projects/${t.slug}/config/profiles/${changed.id}`, {
    cookie: t.owner,
    body: { name: changed.name, description: 'Changed during the lock.', focus },
  });
  expect(update.status).toBe(200);
  const archive = await t.api.request('POST', `/api/projects/${t.slug}/config/profiles/${archived.id}/archive`, {
    cookie: t.owner,
  });
  expect(archive.status).toBe(200);
  const create = await t.api.request('POST', `/api/projects/${t.slug}/config/profiles`, {
    cookie: t.owner,
    body: { name: 'Created during the lock', description: '', focus },
  });
  expect(create.status).toBeLessThan(300);
  const created = (await activeProfiles()).find((profile) => profile.name === 'Created during the lock');
  if (created === undefined) throw new Error('created');
  return { changed: changed.id, archived: archived.id, created: created.id };
}

describe('T14.31 get_dossier gives the instructions of the decider (#133)', () => {
  it('T14.31 decider_context and payload_json_schema of the lock come right after lock_id, before the data: the product, the alternatives, the profiles at their version with their resolved focus, the free instructions; the schema has the facts and the profiles of the snapshot', async () => {
    const { agent, locks } = await served();
    const lock = first(locks);
    const person = await agent.person(lock);
    expect(person.crawler_context.alternatives).toEqual(testConfig().alternatives);
    expect((await agent.saveDossier(lock, minimalDossier(person))).isError).toBe(false);
    const answer = await agent.ok('get_dossier', { lock_id: lock.lock_id, decide_capability: lock.decide_capability });
    expect(Object.keys(answer)).toEqual([
      'lock_id',
      'decider_context',
      'payload_json_schema',
      'github_profile',
      'computed',
      'crawl_dossier',
    ]);
    const read = await agent.dossier(lock);
    const decider = read.decider_context;
    expect(decider.project.summary).toBe(testConfig().project.summary);
    expect(decider.alternatives).toEqual(testConfig().alternatives);
    expect(decider.instructions).toBe(testConfig().instructions);
    expect(decider.profiles.map((profile) => profile.name)).toEqual(testDraftProfiles().map((profile) => profile.name));
    const founders = first(decider.profiles);
    expect(founders.version).toBe(1);
    expect(founders.focus).toContainEqual({
      fact_key: 'roles',
      fact_label: expect.any(String),
      option_key: 'founder',
      option_label: expect.any(String),
    });
    expect(founders.focus).toContainEqual({ fact_key: 'decision_maker', fact_label: expect.any(String) });
    expect(Object.fromEntries(decider.profiles.map((profile) => [String(profile.id), profile.version]))).toEqual(
      lock.profile_versions,
    );
    const schema = JSON.parse(read.payload_json_schema) as {
      properties: { facts: { properties: object }; profile_scores: { properties: object } };
    };
    expect(Object.keys(schema.properties.facts.properties).sort()).toEqual(
      testConfig()
        .facts.map((fact) => fact.key)
        .sort(),
    );
    expect(Object.keys(schema.properties.profile_scores.properties).sort()).toEqual(
      Object.keys(lock.profile_versions).sort(),
    );
  });

  it('T14.31 T14.35 context_only on a lock without a dossier and on a lock with one: lock_id, decider_context and payload_json_schema only, no bit of tools_seen; without context_only: the normal answer and bit 4', async () => {
    const { agent, locks } = await served();
    const lock = first(locks);
    const before = await contextOnly(agent, lock);
    expect(before.isError).toBe(false);
    expect(Object.keys(before.value)).toEqual(['lock_id', 'decider_context', 'payload_json_schema']);
    expect((before.value.decider_context as { alternatives: unknown }).alternatives).toEqual(testConfig().alternatives);
    expect((await lockOf(lock.lock_id))?.tools_seen).toBe(0);
    const person = await agent.person(lock);
    expect((await agent.saveDossier(lock, minimalDossier(person))).isError).toBe(false);
    const after = await contextOnly(agent, lock);
    expect(after.text).toBe(before.text);
    expect((await lockOf(lock.lock_id))?.tools_seen).toBe(3);
    const normal = await agent.call('get_dossier', {
      lock_id: lock.lock_id,
      decide_capability: lock.decide_capability,
      context_only: false,
    });
    expect(Object.keys(normal.value)).toContain('crawl_dossier');
    expect((await lockOf(lock.lock_id))?.tools_seen).toBe(7);
  });

  it('T14.31 context_only keeps the controls of get_dossier: another token, an expired lock, a closed lock, the crawl capability, a lock of another project', async () => {
    const { agent, locks } = await served(2);
    const [a, b] = locks;
    if (a === undefined || b === undefined) throw new Error('two locks');
    const stranger = await t.agent(await t.token());
    expect((await contextOnly(stranger, a)).value.code).toBe('lock_not_found');
    const other = await makeProject(t.writer, { slug: 'other-project', repoFullName: 'acme/other' });
    const elsewhere = await t.agent(await t.token('agent', other.id));
    const crossed = await contextOnly(elsewhere, a);
    expect(crossed.value.code).toBe('lock_not_found');
    expect(crossed.text).not.toContain('decider_context');
    const wrong = await agent.call('get_dossier', {
      lock_id: a.lock_id,
      decide_capability: a.crawl_capability,
      context_only: true,
    });
    expect(wrong.value.code).toBe('capability_invalid');
    expect((await agent.skip(b, 'no_public_info')).isError).toBe(false);
    expect((await contextOnly(agent, b)).value.code).toBe('lock_closed');
    t.api.clock.advance(31 * MINUTE);
    expect((await contextOnly(agent, a)).value.code).toBe('lock_expired');
  });
});

describe('T14.49 the instructions of the lock (#133)', () => {
  it('T14.49 a new version, an archive and a creation of profiles after next_people change neither crawler_context nor decider_context and payload_json_schema (same bytes); the archived profile stays at its version, the created one is absent; a payload built from them is accepted', async () => {
    const { agent, locks } = await served();
    const lock = first(locks);
    const personBefore = await personCall(agent, lock);
    const contextBefore = await contextOnly(agent, lock);
    expect((await personCall(agent, lock)).text).toBe(personBefore.text);
    expect((await contextOnly(agent, lock)).text).toBe(contextBefore.text);
    const { archived, created } = await changeProfiles();
    expect((await personCall(agent, lock)).text).toBe(personBefore.text);
    expect((await contextOnly(agent, lock)).text).toBe(contextBefore.text);
    const person = await agent.person(lock);
    expect((await agent.saveDossier(lock, minimalDossier(person))).isError).toBe(false);
    const read = await agent.dossier(lock);
    const ids = read.decider_context.profiles.map((profile) => profile.id);
    expect(ids).toContain(archived);
    expect(ids).not.toContain(created);
    expect(read.decider_context.profiles.every((profile) => profile.version === 1)).toBe(true);
    const saved = await agent.save(lock, await agent.instructions(), minimalPayload(read));
    expect(saved.isError).toBe(false);
  });

  it('T14.49 a publication of the configuration after next_people changes neither the crawler_context nor the decider_context of the lock; save_enrichment answers config_outdated', async () => {
    const { agent, locks } = await served();
    const lock = first(locks);
    const instructions = await agent.instructions();
    const personBefore = await personCall(agent, lock);
    const contextBefore = await contextOnly(agent, lock);
    await publishNewVersion();
    expect((await personCall(agent, lock)).text).toBe(personBefore.text);
    expect((await contextOnly(agent, lock)).text).toBe(contextBefore.text);
    const person = await agent.person(lock);
    expect(person.crawler_context.alternatives).toEqual(testConfig().alternatives);
    expect((await agent.saveDossier(lock, minimalDossier(person))).isError).toBe(false);
    const read = await agent.dossier(lock);
    expect(read.decider_context.project.summary).toBe(testConfig().project.summary);
    expect(read.decider_context.alternatives).toEqual(testConfig().alternatives);
    expect((await agent.save(lock, instructions, minimalPayload(read))).value.code).toBe('config_outdated');
  });

  it('T14.49 profiles published during the calls never change the instructions of a lock (each answer is the snapshot)', async () => {
    const { agent, locks } = await served();
    const lock = first(locks);
    const baseline = await contextOnly(agent, lock);
    const profile = first(await activeProfiles());
    const focus = first(testDraftProfiles()).focus;
    for (let round = 1; round <= 5; round += 1) {
      const [update, ...answers] = await Promise.all([
        t.api.request('PUT', `/api/projects/${t.slug}/config/profiles/${profile.id}`, {
          cookie: t.owner,
          body: { name: profile.name, description: `Round ${round}.`, focus },
        }),
        contextOnly(agent, lock),
        contextOnly(agent, lock),
        contextOnly(agent, lock),
      ]);
      expect(update.status).toBe(200);
      for (const answer of answers) expect(answer.text).toBe(baseline.text);
    }
  });

  it('T14.49 an email written in the product, a description or the free instructions comes out masked in get_person and in get_dossier', async () => {
    await t.reset({ publish: false });
    const config = testConfig();
    await publishV1(t.api, t.owner, superuser(), {
      ...config,
      project: { summary: `Write to ${ADDRESS} for the offer.` },
      instructions: `${config.instructions}\nContact: ${ADDRESS}`,
      facts: config.facts.map((fact) =>
        fact.key === 'roles' ? { ...fact, description: `${fact.description} (ask ${ADDRESS})` } : fact,
      ),
      draft_profiles: testDraftProfiles().map((profile) => ({
        ...profile,
        description: `${profile.description} ${ADDRESS}`,
      })),
    });
    const { agent, locks } = await served();
    const lock = first(locks);
    for (const answer of [await personCall(agent, lock), await contextOnly(agent, lock)]) {
      expect(answer.isError).toBe(false);
      expect(answer.text).not.toContain('acme.example');
      expect(JSON.stringify(answer.value)).not.toContain('acme.example');
    }
    const person = await agent.person(lock);
    expect((await agent.saveDossier(lock, minimalDossier(person))).isError).toBe(false);
    const full = await agent.call('get_dossier', { lock_id: lock.lock_id, decide_capability: lock.decide_capability });
    expect(full.text).not.toContain('acme.example');
  });

  it('T14.49 a lock of another project: lock_not_found, without any instruction', async () => {
    const { locks } = await served();
    const lock = first(locks);
    const other = await makeProject(t.writer, { slug: 'other-project', repoFullName: 'acme/other' });
    const elsewhere = await t.agent(await t.token('agent', other.id));
    for (const answer of [
      await personCall(elsewhere, lock),
      await elsewhere.call('get_dossier', { lock_id: lock.lock_id, decide_capability: lock.decide_capability }),
    ]) {
      expect(answer.value.code).toBe('lock_not_found');
      expect(answer.text).not.toMatch(/crawler_context|decider_context|payload_json_schema/);
    }
  });

  it('T14.49 T14.35 a lock without config_version: config_outdated on get_person, save_dossier and get_dossier (after capability_invalid, before dossier_missing), the lock not closed and no bit of tools_seen', async () => {
    const { agent, locks } = await served();
    const lock = first(locks);
    await superuser().query('UPDATE locks SET config_version = NULL WHERE lock_id = $1', [lock.lock_id]);
    const wrong = await agent.call('get_person', { lock_id: lock.lock_id, crawl_capability: lock.decide_capability });
    expect(wrong.value.code).toBe('capability_invalid');
    const answers = [
      await personCall(agent, lock),
      await agent.call('save_dossier', {
        lock_id: lock.lock_id,
        crawl_capability: lock.crawl_capability,
        crawl_dossier: {
          pages_attempted: [],
          pages_visited: [],
          sources: [],
          emails: [],
          emails_truncated: false,
          public_accounts: [],
          searches: [],
        },
      }),
      await agent.call('get_dossier', { lock_id: lock.lock_id, decide_capability: lock.decide_capability }),
      await contextOnly(agent, lock),
    ];
    expect(answers.map((answer) => answer.value.code)).toEqual(Array(4).fill('config_outdated'));
    expect(await lockOf(lock.lock_id)).toMatchObject({ status: 'active', tools_seen: 0, refusals: 0 });
    const { rows } = await superuser().query('SELECT count(*)::int AS n FROM lock_dossiers');
    expect(rows[0]).toEqual({ n: 0 });
  });

  it('T14.49 the configuration of the lock unreadable when the tool reads it (as after a deletion of the project between the acceptance of the call and the reading, simulated by hiding config_versions from the api): lock_not_found, never an internal error', async () => {
    const { agent, locks } = await served();
    const lock = first(locks);
    await superuser().query('ALTER TABLE config_versions ENABLE ROW LEVEL SECURITY');
    await superuser().query('ALTER TABLE config_versions FORCE ROW LEVEL SECURITY');
    await superuser().query(
      `CREATE POLICY test_hidden_config ON config_versions USING (current_user <> 'gitaudience')`,
    );
    try {
      for (const answer of [await personCall(agent, lock), await contextOnly(agent, lock)]) {
        expect(answer.isError).toBe(true);
        expect(answer.value.code).toBe('lock_not_found');
      }
    } finally {
      await superuser().query('DROP POLICY test_hidden_config ON config_versions');
      await superuser().query('ALTER TABLE config_versions NO FORCE ROW LEVEL SECURITY');
      await superuser().query('ALTER TABLE config_versions DISABLE ROW LEVEL SECURITY');
    }
  });

  it('T14.49 the profiles of another project are never read, even with a snapshot that names their id: the snapshot is no longer readable, lock_not_found', async () => {
    const { agent, locks } = await served();
    const lock = first(locks);
    const other = await makeProject(t.writer, { slug: 'other-project', repoFullName: 'acme/other' });
    const { profile } = await makeTargetProfile(t.writer, { projectId: other.id, name: 'Foreign profile' });
    await superuser().query(
      `UPDATE locks SET profile_versions = profile_versions || jsonb_build_object($2::text, 1) WHERE lock_id = $1`,
      [lock.lock_id, String(profile.id)],
    );
    for (const answer of [await contextOnly(agent, lock), await personCall(agent, lock)]) {
      expect(answer.isError).toBe(true);
      expect(answer.value.code).toBe('lock_not_found');
      expect(answer.text).not.toContain('Foreign profile');
    }
  });

  it('T14.49 the profiles of the lock unreadable when the tool reads them (as after a deletion of the project between the reading of the configuration and that of the profiles, simulated by hiding target_profile_versions from the api): lock_not_found, never instructions without profiles', async () => {
    const { agent, locks } = await served();
    const lock = first(locks);
    expect(Object.keys(lock.profile_versions).length).toBeGreaterThan(0);
    await superuser().query('ALTER TABLE target_profile_versions ENABLE ROW LEVEL SECURITY');
    await superuser().query('ALTER TABLE target_profile_versions FORCE ROW LEVEL SECURITY');
    await superuser().query(
      `CREATE POLICY test_hidden_profiles ON target_profile_versions USING (current_user <> 'gitaudience')`,
    );
    try {
      for (const answer of [await contextOnly(agent, lock), await personCall(agent, lock)]) {
        expect(answer.isError).toBe(true);
        expect(answer.value.code).toBe('lock_not_found');
      }
    } finally {
      await superuser().query('DROP POLICY test_hidden_profiles ON target_profile_versions');
      await superuser().query('ALTER TABLE target_profile_versions NO FORCE ROW LEVEL SECURITY');
      await superuser().query('ALTER TABLE target_profile_versions DISABLE ROW LEVEL SECURITY');
    }
  });

  it('T14.49 a snapshot whose profile is no longer readable (an unknown id, a key that is not an id): every tool of the lock answers lock_not_found, save_enrichment counts no refusal and closes nothing, never an internal error', async () => {
    for (const extra of ['999999', 'abc']) {
      await t.reset();
      const { agent, locks } = await served();
      const lock = first(locks);
      const instructions = await agent.instructions();
      const payload = minimalPayload(await agent.withContext(instructions, lock));
      await superuser().query(
        `UPDATE locks SET profile_versions = profile_versions || jsonb_build_object($2::text, 1) WHERE lock_id = $1`,
        [lock.lock_id, extra],
      );
      for (const answer of [await contextOnly(agent, lock), await personCall(agent, lock)]) {
        expect([extra, answer.value.code]).toEqual([extra, 'lock_not_found']);
      }
      // The profile_versions sent as the lock holds them (a key that is not an id cannot be sent: refused by the schema).
      const sent = { ...lock.profile_versions, ...(extra === 'abc' ? {} : { [extra]: 1 }) };
      const saved = await agent.save({ lock_id: lock.lock_id, profile_versions: sent }, instructions, payload);
      expect([extra, saved.value.code]).toEqual([extra, 'lock_not_found']);
      expect(await lockOf(lock.lock_id)).toMatchObject({ status: 'active', refusals: 0 });
    }
  });
});

describe('T14.52 the size of the answers of get_person and get_dossier (#135)', () => {
  /** `tools/list` as it leaves the server, without the parsing of an MCP client. */
  async function listedTools(token: string): Promise<Array<{ name: string; _meta?: Record<string, unknown> }>> {
    const response = await fetch(`${t.api.base}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> };
    };
    return body.result.tools;
  }

  /** The `_meta` of each tool, by name, the 7 agent tools only. */
  function metaByName(tools: ReadonlyArray<{ name: string; _meta?: Record<string, unknown> }>) {
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'get_dossier',
      'get_instructions',
      'get_person',
      'next_people',
      'save_dossier',
      'save_enrichment',
      'skip_person',
    ]);
    return Object.fromEntries(tools.map((tool) => [tool.name, tool._meta]));
  }

  function expectSizeOnSubAgentToolsOnly(meta: Record<string, Record<string, unknown> | undefined>) {
    expect(meta.get_person).toEqual({ 'anthropic/maxResultSizeChars': MCP_RESULT_CHARS_MAX });
    expect(meta.get_dossier).toEqual({ 'anthropic/maxResultSizeChars': MCP_RESULT_CHARS_MAX });
    for (const name of ['get_instructions', 'next_people', 'save_dossier', 'save_enrichment', 'skip_person']) {
      expect([name, meta[name]]).toEqual([name, undefined]);
    }
  }

  it('T14.52 tools/list declares anthropic/maxResultSizeChars on get_person and get_dossier only, with MCP_RESULT_CHARS_MAX', async () => {
    expect(MCP_RESULT_CHARS_MAX).toBe(150_000);
    expectSizeOnSubAgentToolsOnly(metaByName(await listedTools(await t.token())));
  });

  it('T14.52 the MCP client of the SDK receives the same key on get_person and get_dossier only', async () => {
    const agent = await t.agent(await t.token());
    expectSizeOnSubAgentToolsOnly(metaByName(await agent.listToolsWithMeta()));
  });

  it('T14.52 the read tools declare no size', async () => {
    const tools = await listedTools(await t.token('read'));
    expect(tools.map((tool) => tool.name).sort()).toEqual(['get_audience_stats', 'search_people']);
    expect(tools.every((tool) => tool._meta === undefined)).toBe(true);
  });
});
