import { projectViewSchema } from '@gitaudience/shared';
import { type FakeAgent, minimalDossier, minimalPayload } from '@test/fake-agent/agent.js';
import { type EnrichmentTest, enrichOne, startEnrichmentTest } from '@test/support/enrichment.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Fiche 14 « Vérification des outils », fiche 22 and fiche 21 (v16 step 4,
 * #108, #110): the bits of `locks.tools_seen`, the proof of the tools of the
 * sub-agents, `dossier_missing`, the change of the name of the MCP server,
 * and the token used at the step 5 of the onboarding.
 */

const MINUTE = 60_000;

let t: EnrichmentTest;
beforeAll(async () => {
  t = await startEnrichmentTest();
});
afterAll(async () => t.close());
beforeEach(async () => t.reset());

const superuser = () => t.db.pool('superuser');

async function settings() {
  const { rows } = await superuser().query<{
    subagent_mode: string | null;
    subagent_tools_checked_at: Date | null;
    subagent_tools_missing_at: Date | null;
    mcp_server_name_changed_at: Date | null;
  }>(
    'SELECT subagent_mode, subagent_tools_checked_at, subagent_tools_missing_at, mcp_server_name_changed_at FROM projects WHERE slug = $1',
    [t.slug],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('no settings');
  return row;
}

async function toolsSeen(lockId: string): Promise<number | undefined> {
  const { rows } = await superuser().query<{ tools_seen: number }>('SELECT tools_seen FROM locks WHERE lock_id = $1', [
    lockId,
  ]);
  return rows[0]?.tools_seen;
}

async function rename(name: string): Promise<void> {
  const response = await t.api.request('PUT', `/api/projects/${t.slug}/mcp-server-name`, {
    cookie: t.owner,
    body: { mcp_server_name: name },
  });
  expect(response.status).toBe(200);
}

/** People served, with the instructions of the main agent and the `decider_context` of the first lock (#133). */
async function serve(agent: FakeAgent, n: number) {
  await t.people(n);
  const plain = await agent.instructions();
  const locks = await agent.next(n, plain);
  const [lock] = locks;
  if (lock === undefined) throw new Error('nobody served');
  return { instructions: await agent.withContext(plain, lock), locks };
}

function three<T>(items: readonly T[]): [T, T, T] {
  const [a, b, c] = items;
  if (a === undefined || b === undefined || c === undefined) throw new Error('three items');
  return [a, b, c];
}

describe('T14.35 the check of the tools (#108, #110)', () => {
  it('T14.35 each accepted call of get_person, save_dossier and get_dossier sets its bit (1, 2, 4); a refused call sets none; the retake of the lock sets tools_seen back to 0', async () => {
    const agent = await t.agent(await t.token());
    const { instructions, locks } = await serve(agent, 1);
    const [lock] = locks;
    if (lock === undefined) throw new Error('served');
    await agent.call('get_person', { lock_id: lock.lock_id, crawl_capability: lock.decide_capability });
    await agent.call('get_dossier', { lock_id: lock.lock_id, decide_capability: lock.decide_capability });
    expect(await toolsSeen(lock.lock_id)).toBe(0);
    const person = await agent.person(lock);
    expect(await toolsSeen(lock.lock_id)).toBe(1);
    await agent.saveDossier(lock, minimalDossier(person));
    expect(await toolsSeen(lock.lock_id)).toBe(3);
    await agent.dossier(lock);
    expect(await toolsSeen(lock.lock_id)).toBe(7);
    t.api.clock.advance(31 * MINUTE);
    const [again] = await agent.next(1, instructions);
    if (again === undefined) throw new Error('taken again');
    expect(await toolsSeen(again.lock_id)).toBe(0);
  });

  it('T14.35 the three bits under one lock, then an accepted save_enrichment: subagent_tools_checked_at = now and subagent_mode = tools, from fallback too; a second proof writes nothing', async () => {
    await superuser().query(`UPDATE projects SET subagent_mode = 'fallback' WHERE slug = $1`, [t.slug]);
    const agent = await t.agent(await t.token());
    const { instructions, locks } = await serve(agent, 2);
    const [a, b] = locks;
    if (a === undefined || b === undefined) throw new Error('two locks');
    const at = t.api.clock.now();
    expect((await enrichOne(agent, instructions, a)).isError).toBe(false);
    expect(await settings()).toMatchObject({ subagent_mode: 'tools', subagent_tools_checked_at: at });
    t.api.clock.advance(MINUTE);
    expect((await enrichOne(agent, instructions, b)).isError).toBe(false);
    expect((await settings()).subagent_tools_checked_at).toEqual(at);
  });

  it('T14.35 an accepted save_enrichment outside the fallback without the three bits sets nothing, neither tools nor fallback; nor bits spread over two locks, nor a refused save_enrichment', async () => {
    const agent = await t.agent(await t.token());
    const { instructions, locks } = await serve(agent, 3);
    const [split1, split2, refused] = three(locks);
    // Bits 1 and 2 under the first lock, bits 2 and 4 under the second.
    const person1 = await agent.person(split1);
    await agent.saveDossier(split1, minimalDossier(person1));
    expect((await agent.save(split1, instructions, minimalPayload(instructions))).isError).toBe(false);
    const login2 = split2.login;
    const github2 = `https://github.com/${login2}`;
    await agent.saveDossier(split2, {
      pages_attempted: [],
      pages_visited: [],
      sources: [{ source_id: 's1', url: github2, kind: 'github_profile', notes: 'Public GitHub profile.' }],
      emails: [],
      emails_truncated: false,
      public_accounts: [],
      searches: [],
    });
    await agent.dossier(split2);
    expect(await toolsSeen(split2.lock_id)).toBe(6);
    expect((await agent.save(split2, instructions, minimalPayload(instructions))).isError).toBe(false);
    expect(await settings()).toMatchObject({ subagent_mode: null, subagent_tools_checked_at: null });
    // The three bits, then a refused save_enrichment.
    const person3 = await agent.person(refused);
    await agent.saveDossier(refused, minimalDossier(person3));
    await agent.dossier(refused);
    expect(await toolsSeen(refused.lock_id)).toBe(7);
    const { summary: _summary, ...invalid } = minimalPayload(instructions);
    expect((await agent.save(refused, instructions, invalid)).value.code).toBe('validation');
    expect(await settings()).toMatchObject({ subagent_mode: null, subagent_tools_checked_at: null });
  });

  it('T14.35 the first dossier_missing sets subagent_tools_missing_at (« outils MCP absents » while the mode is null), a second one does not write it again', async () => {
    const agent = await t.agent(await t.token());
    const { instructions, locks } = await serve(agent, 2);
    const [a, b] = locks;
    if (a === undefined || b === undefined) throw new Error('two locks');
    const at = t.api.clock.now();
    expect((await agent.save(a, instructions, minimalPayload(instructions))).value.code).toBe('dossier_missing');
    expect(await settings()).toMatchObject({ subagent_tools_missing_at: at, subagent_mode: null });
    t.api.clock.advance(MINUTE);
    expect((await agent.save(b, instructions, minimalPayload(instructions))).value.code).toBe('dossier_missing');
    expect((await settings()).subagent_tools_missing_at).toEqual(at);
    const view = await t.api.request('GET', `/api/projects/${t.slug}`, { cookie: t.owner });
    const project = projectViewSchema.parse(await view.json());
    expect(project.subagentMode).toBeNull();
    expect(project.subagentToolsMissingAt).toBe(at.toISOString());
  });

  it('T14.35 a change of mcp_server_name resets the three columns and sets mcp_server_name_changed_at; then a lock created before it, even with its three bits, sets no proof and its dossier_missing no missing date; a lock created after sets them', async () => {
    const agent = await t.agent(await t.token());
    const { instructions, locks } = await serve(agent, 2);
    const [proven, missing] = locks;
    if (proven === undefined || missing === undefined) throw new Error('two locks');
    await superuser().query(
      `UPDATE projects SET subagent_tools_checked_at = $1, subagent_mode = 'tools', subagent_tools_missing_at = $1 WHERE slug = $2`,
      [new Date('2026-11-10T00:00:00.000Z'), t.slug],
    );
    t.api.clock.advance(MINUTE);
    await rename('ga-prod');
    expect(await settings()).toEqual({
      subagent_mode: null,
      subagent_tools_checked_at: null,
      subagent_tools_missing_at: null,
      mcp_server_name_changed_at: t.api.clock.now(),
    });
    t.api.clock.advance(MINUTE);
    // The locks taken under the old name: they prove nothing.
    expect((await enrichOne(agent, instructions, proven)).isError).toBe(false);
    expect((await agent.save(missing, instructions, minimalPayload(instructions))).value.code).toBe('dossier_missing');
    expect(await settings()).toMatchObject({
      subagent_mode: null,
      subagent_tools_checked_at: null,
      subagent_tools_missing_at: null,
    });
    // Under the new name.
    const renamed = await agent.instructions();
    await t.people(2);
    const [after, afterMissing] = await agent.next(2, renamed);
    if (after === undefined || afterMissing === undefined) throw new Error('two locks');
    const afterPayload = minimalPayload(await agent.context(afterMissing));
    expect((await agent.save(afterMissing, renamed, afterPayload)).value.code).toBe('dossier_missing');
    expect((await enrichOne(agent, renamed, after)).isError).toBe(false);
    expect(await settings()).toMatchObject({
      subagent_mode: 'tools',
      subagent_tools_checked_at: t.api.clock.now(),
      subagent_tools_missing_at: t.api.clock.now(),
    });
  });

  it('T14.35 race: instructions obtained before the change of name, then next_people sent after it with the old mcp_server_name: instructions_outdated, no lock, no proof nor missing date possible', async () => {
    const agent = await t.agent(await t.token());
    await t.people(1);
    const before = await agent.instructions();
    t.api.clock.advance(MINUTE);
    await rename('ga-prod');
    const answer = await agent.call('next_people', {
      n: 1,
      config_version: before.config_version,
      profiles_revision: before.profiles_revision,
      mcp_server_name: before.mcp_server_name,
    });
    expect(answer.value.code).toBe('instructions_outdated');
    const { rows } = await superuser().query('SELECT count(*)::int AS n FROM locks');
    expect(rows[0]).toEqual({ n: 0 });
    expect(await settings()).toMatchObject({
      subagent_mode: null,
      subagent_tools_checked_at: null,
      subagent_tools_missing_at: null,
    });
  });
});

describe("T14.35 the bits read by the closing UPDATE (revue de l'étape 4)", () => {
  it('T14.35 a get_dossier accepted while save_enrichment runs (bit 4 set before the closing of the lock) counts in the proof: tools_seen is read from the RETURNING of the closing UPDATE', async () => {
    const agent = await t.agent(await t.token());
    const { instructions, locks } = await serve(agent, 1);
    const [lock] = locks;
    if (lock === undefined) throw new Error('served');
    const person = await agent.person(lock);
    expect((await agent.saveDossier(lock, minimalDossier(person))).isError).toBe(false);
    expect(await toolsSeen(lock.lock_id)).toBe(3);
    const decider = await superuser().connect();
    try {
      // The statement of get_dossier that accepts the call, not committed yet.
      await decider.query('BEGIN');
      await decider.query('UPDATE locks SET tools_seen = tools_seen | 4 WHERE lock_id = $1', [lock.lock_id]);
      const saving = agent.save(lock, instructions, minimalPayload(instructions));
      await waitingOnALock(1);
      await decider.query('COMMIT');
      expect((await saving).isError).toBe(false);
    } finally {
      decider.release();
    }
    expect(await settings()).toMatchObject({ subagent_mode: 'tools', subagent_tools_checked_at: t.api.clock.now() });
  });
});

describe("T22.13 the proof bound to the name frozen in the lock (revue de l'étape 4)", () => {
  it('T22.13 race: a lock taken under the old name whose creation is dated after mcp_server_name_changed_at (the rename timestamped before its transaction) sets neither a proof nor a missing date', async () => {
    const agent = await t.agent(await t.token());
    const { instructions, locks } = await serve(agent, 2);
    const [proven, missing] = locks;
    if (proven === undefined || missing === undefined) throw new Error('two locks');
    t.api.clock.advance(MINUTE);
    await rename('ga-prod');
    // The interleaving of the race: the locks were taken under the old name, after the instant of the rename.
    await superuser().query(
      `UPDATE locks SET created_at = (SELECT mcp_server_name_changed_at FROM projects WHERE slug = $1) + interval '1 second'`,
      [t.slug],
    );
    t.api.clock.advance(MINUTE);
    expect((await enrichOne(agent, instructions, proven)).isError).toBe(false);
    expect((await agent.save(missing, instructions, minimalPayload(instructions))).value.code).toBe('dossier_missing');
    expect(await settings()).toMatchObject({
      subagent_mode: null,
      subagent_tools_checked_at: null,
      subagent_tools_missing_at: null,
    });
  });

  it('T22.13 each lock freezes the revision of the name of the MCP server it was taken under; a real change of the name moves it by one, the same name does not', async () => {
    const agent = await t.agent(await t.token());
    await serve(agent, 1);
    await rename(`gitaudience-${t.slug}`);
    await rename('ga-prod');
    await serve(agent, 1);
    const { rows } = await superuser().query(
      'SELECT mcp_server_name_revision FROM locks ORDER BY created_at, person_id',
    );
    expect(rows).toEqual([{ mcp_server_name_revision: 0 }, { mcp_server_name_revision: 1 }]);
    const { rows: settings } = await superuser().query(
      'SELECT mcp_server_name_revision FROM projects WHERE slug = $1',
      [t.slug],
    );
    expect(settings).toEqual([{ mcp_server_name_revision: 1 }]);
  });

  it('T22.13 A → B → A: a lock taken under the first A sets neither a proof nor a missing date after the return to A', async () => {
    const agent = await t.agent(await t.token());
    const { instructions, locks } = await serve(agent, 2);
    const [proven, missing] = locks;
    if (proven === undefined || missing === undefined) throw new Error('two locks');
    t.api.clock.advance(MINUTE);
    await rename('ga-prod');
    t.api.clock.advance(MINUTE);
    await rename(`gitaudience-${t.slug}`);
    t.api.clock.advance(MINUTE);
    expect((await enrichOne(agent, instructions, proven)).isError).toBe(false);
    expect((await agent.save(missing, instructions, minimalPayload(instructions))).value.code).toBe('dossier_missing');
    expect(await settings()).toMatchObject({
      subagent_mode: null,
      subagent_tools_checked_at: null,
      subagent_tools_missing_at: null,
    });
  });
});

describe('T22.13 mcp_server_name and the proof of the tools (parts of /mcp, #108, #110)', () => {
  it('T22.13 after the change, an accepted save_enrichment under a lock created before it, with the three tools, sets nothing, nor a dossier_missing; under a lock created after, they set; next_people with the old name: instructions_outdated, no lock', async () => {
    const agent = await t.agent(await t.token());
    const { instructions, locks } = await serve(agent, 2);
    const [old, oldMissing] = locks;
    if (old === undefined || oldMissing === undefined) throw new Error('two locks');
    t.api.clock.advance(MINUTE);
    await rename('My_Server2');
    t.api.clock.advance(MINUTE);
    expect((await enrichOne(agent, instructions, old)).isError).toBe(false);
    expect((await agent.save(oldMissing, instructions, minimalPayload(instructions))).value.code).toBe(
      'dossier_missing',
    );
    expect(await settings()).toMatchObject({ subagent_tools_checked_at: null, subagent_tools_missing_at: null });
    await t.people(2);
    const stale = await agent.call('next_people', {
      n: 2,
      config_version: instructions.config_version,
      profiles_revision: instructions.profiles_revision,
      mcp_server_name: instructions.mcp_server_name,
    });
    expect(stale.value.code).toBe('instructions_outdated');
    const renamed = await agent.instructions();
    expect(renamed.mcp_server_name).toBe('My_Server2');
    expect(renamed.required_tools.decider).toEqual(['mcp__My_Server2__get_dossier']);
    const [fresh, freshMissing] = await agent.next(2, renamed);
    if (fresh === undefined || freshMissing === undefined) throw new Error('two locks');
    const freshPayload = minimalPayload(await agent.context(freshMissing));
    expect((await agent.save(freshMissing, renamed, freshPayload)).value.code).toBe('dossier_missing');
    expect((await enrichOne(agent, renamed, fresh)).isError).toBe(false);
    const after = await settings();
    expect(after.subagent_tools_checked_at).not.toBeNull();
    expect(after.subagent_tools_missing_at).not.toBeNull();
  });

  it('T22.13 with subagent_mode = fallback, the proof of the three tools sets the mode to tools and subagent_tools_checked_at; a fallback after tools changes nothing; a fallback alone leaves subagent_tools_checked_at null', async () => {
    const agent = await t.agent(await t.token());
    const { instructions, locks } = await serve(agent, 3);
    const [fallback, proven, late] = three(locks);
    const fallbackPerson = await agent.person(fallback);
    expect(
      (
        await agent.save(fallback, instructions, minimalPayload(instructions), {
          crawl_dossier: minimalDossier(fallbackPerson),
        })
      ).isError,
    ).toBe(false);
    expect(await settings()).toMatchObject({ subagent_mode: 'fallback', subagent_tools_checked_at: null });
    expect((await enrichOne(agent, instructions, proven)).isError).toBe(false);
    const promoted = await settings();
    expect(promoted).toMatchObject({ subagent_mode: 'tools', subagent_tools_checked_at: t.api.clock.now() });
    const latePerson = await agent.person(late);
    await agent.save(late, instructions, minimalPayload(instructions), { crawl_dossier: minimalDossier(latePerson) });
    expect(await settings()).toEqual(promoted);
  });
});

describe('T21.3 step 5: the agent connected (part of /mcp, #110)', () => {
  it('T21.3 a call of get_instructions without a published configuration answers no_published_config and marks the token as used', async () => {
    await t.reset({ publish: false });
    const token = await t.token();
    const { rows: before } = await superuser().query<{ last_used_at: Date | null }>(
      'SELECT last_used_at FROM api_tokens ORDER BY id DESC LIMIT 1',
    );
    expect(before[0]?.last_used_at).toBeNull();
    const agent = await t.agent(token);
    const answer = await agent.call('get_instructions');
    expect([answer.isError, answer.value.code]).toEqual([true, 'no_published_config']);
    // The agent is told what to do: finish step 6 in the console, then run the prompt again.
    expect(answer.value.message).toBe(
      'The configuration is not published yet: finish step 6 of the project setup in the console (Publish configuration and start sync), wait for the calibration prompt at step 7, then run it again.',
    );
    const { rows } = await superuser().query<{ last_used_at: Date | null }>(
      'SELECT last_used_at FROM api_tokens ORDER BY id DESC LIMIT 1',
    );
    expect(rows[0]?.last_used_at).not.toBeNull();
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
