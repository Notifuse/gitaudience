import { saveLockDossier } from '@gitaudience/db/enrichment/write';
import { makeCrawlDossier } from '@test/factories/index.js';
import { minimalDossier, minimalPayload } from '@test/fake-agent/agent.js';
import { type EnrichmentTest, enrichOne, startEnrichmentTest } from '@test/support/enrichment.js';
import { bearer } from '@test/support/mcp.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../infra/logging/logger.js';

/**
 * Fiche 04 (v16 step 4, #108): the logs of a whole pass of a lock (threat
 * 7), the tools by scope (T04.16) and the inputs too large (T04.17), through
 * /mcp.
 */

const ADDRESS = 'lena.k@acme-mail.example';
const lines: string[] = [];

let t: EnrichmentTest;
beforeAll(async () => {
  t = await startEnrichmentTest({
    env: { LOG_LEVEL: 'trace' },
    logDestination: { write: (line: string) => void lines.push(line) },
  });
});
afterAll(async () => t.close());
beforeEach(async () => {
  await t.reset();
  lines.length = 0;
});

const superuser = () => t.db.pool('superuser');

async function counts() {
  const { rows } = await superuser().query(
    `SELECT (SELECT count(*)::int FROM locks) AS locks, (SELECT count(*)::int FROM lock_dossiers) AS dossiers,
       (SELECT coalesce(sum(refusals), 0)::int FROM locks) AS refusals, (SELECT count(*)::int FROM enrichments) AS enrichments`,
  );
  return rows[0];
}

describe('T04.7 threat 7: secrets in the logs (v16, #108)', () => {
  it('T04.7 after a whole pass of a lock (next_people, get_person, save_dossier with an address, get_dossier, save_enrichment, and a capability_invalid), the logs of the api hold neither a capability in clear nor the address of the dossier', async () => {
    await t.people(1);
    const agent = await t.agent(await t.token());
    const instructions = await agent.instructions();
    const [lock] = await agent.next(1, instructions);
    if (lock === undefined) throw new Error('served');
    const person = await agent.person(lock);
    const refused = await agent.call('get_dossier', {
      lock_id: lock.lock_id,
      decide_capability: lock.crawl_capability,
    });
    expect(refused.value.code).toBe('capability_invalid');
    const dossier = minimalDossier(person, { emails: [{ email: ADDRESS, source_url: person.person.github_url }] });
    expect((await agent.saveDossier(lock, dossier)).isError).toBe(false);
    const read = await agent.dossier(lock);
    expect((await agent.save(lock, instructions, minimalPayload(read))).isError).toBe(false);
    const log = lines.join('');
    expect(log).toContain('/mcp');
    expect(log).not.toContain(lock.crawl_capability);
    expect(log).not.toContain(lock.decide_capability);
    expect(log).not.toContain('lena.k');
    expect(log).not.toContain('acme-mail.example');
  });
});

describe("T04.7 a failed query that carries a dossier (revue de l'étape 4)", () => {
  it('T04.7 a real error of Drizzle and PostgreSQL on the insertion of a dossier with an address is logged without the address, the query nor its params', async () => {
    const dossier = makeCrawlDossier({ emails: [{ email: ADDRESS, source_url: 'https://acme.example/team' }] });
    const error = await saveLockDossier(
      t.writer,
      { personId: 2_000_000_000, lockId: '00000000-0000-4000-a000-0000000000ff', crawlDossier: dossier },
      t.api.clock.now(),
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    const written: string[] = [];
    createLogger('info', 'test', { write: (line: string) => void written.push(line) }).error({ err: error }, 'failed');
    const line = written.join('');
    expect(line).not.toContain('lena.k');
    expect(line).not.toContain('acme-mail.example');
    expect(line).not.toMatch(/insert into|params/i);
    expect(JSON.parse(line).err.cause).toMatchObject({
      errorCode: '23503',
      constraint: 'lock_dossiers_person_id_people_id_fk',
    });
  });
});

describe('T04.16 the tools by scope', () => {
  it('T04.16 a read token that calls next_people, save_dossier or get_dossier gets forbidden_scope; the list of the tools follows the scope', async () => {
    const reader = await t.agent(await t.token('read'));
    for (const tool of ['next_people', 'save_dossier', 'get_dossier', 'get_instructions', 'save_enrichment']) {
      const answer = await reader.call(tool, {});
      expect([tool, answer.value.code]).toEqual([tool, 'forbidden_scope']);
    }
    expect((await reader.listTools()).sort()).toEqual(['get_audience_stats', 'search_people']);
    const agent = await t.agent(await t.token('agent'));
    expect((await agent.listTools()).sort()).toEqual(
      [
        'get_dossier',
        'get_instructions',
        'get_person',
        'next_people',
        'save_dossier',
        'save_enrichment',
        'skip_person',
      ].sort(),
    );
  });

  it('T04.16 an agent token that calls search_people or get_audience_stats gets forbidden_scope, the tool not called', async () => {
    await t.people(1);
    const agent = await t.agent(await t.token('agent'));
    for (const tool of ['search_people', 'get_audience_stats']) {
      const answer = await agent.call(tool, {});
      expect([tool, answer.isError, answer.value.code]).toEqual([tool, true, 'forbidden_scope']);
    }
    // Before the validation of the input too: an input the tool would refuse gets forbidden_scope.
    const invalid = await agent.call('search_people', { limit: 999, unknown: true });
    expect(invalid.value.code).toBe('forbidden_scope');
    const reader = await t.agent(await t.token('read'));
    expect((await reader.call('get_audience_stats', {})).isError).toBe(false);
    expect((await reader.call('search_people', {})).isError).toBe(false);
  });
});

describe('T04.17 an input too large', () => {
  it('T04.17 refused without calling the tool (validation, nothing written, no refusal counted): next_people with n = 11, a lock_id that is no UUID, a model of more than 120 characters, a crawl_dossier of more than 10 KB passed to save_dossier', async () => {
    await t.people(1);
    const agent = await t.agent(await t.token());
    const instructions = await agent.instructions();
    const tooMany = await agent.call('next_people', {
      n: 11,
      config_version: instructions.config_version,
      profiles_revision: instructions.profiles_revision,
      mcp_server_name: instructions.mcp_server_name,
    });
    expect(tooMany.value.code).toBe('validation');
    expect(await counts()).toEqual({ locks: 0, dossiers: 0, refusals: 0, enrichments: 0 });
    const [lock] = await agent.next(1, instructions);
    if (lock === undefined) throw new Error('served');
    const person = await agent.person(lock);
    const notUuid = await agent.call('get_person', { lock_id: 'lock-1', crawl_capability: lock.crawl_capability });
    expect(notUuid.value.code).toBe('validation');
    const context = await agent.context(lock);
    const longModel = await agent.save(lock, instructions, minimalPayload(context), { model: 'm'.repeat(121) });
    expect(longModel.value.code).toBe('validation');
    const large = minimalDossier(person, {
      sources: [{ source_id: 's1', url: person.person.github_url, kind: 'github_profile', notes: 'é'.repeat(3000) }],
      public_accounts: Array.from({ length: 10 }, (_, k) => ({
        type: 'other',
        url: `https://acme.example/${'x'.repeat(400)}${k}`,
        source_url: person.person.github_url,
      })),
    });
    expect(new TextEncoder().encode(JSON.stringify(large)).length).toBeGreaterThan(10_240);
    const tooLarge = await agent.saveDossier(lock, large);
    expect(tooLarge.value.code).toBe('validation');
    expect(await counts()).toEqual({ locks: 1, dossiers: 0, refusals: 0, enrichments: 0 });
  });

  it('T04.17 a body of more than 100 kB: HTTP 413; the crawl_dossier of the fallback is not checked before the tool: of more than 10 KB, it reaches the tool, which refuses it and counts it (T14.34)', async () => {
    await t.people(1);
    const token = await t.token();
    const agent = await t.agent(token);
    const instructions = await agent.instructions();
    const [lock] = await agent.next(1, instructions);
    if (lock === undefined) throw new Error('served');
    const person = await agent.person(lock);
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_instructions', arguments: { padding: 'x'.repeat(101 * 1024) } },
    });
    const response = await fetch(`${t.api.base}/mcp`, {
      method: 'POST',
      headers: { ...bearer(token), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body,
    });
    expect(response.status).toBe(413);
    const large = minimalDossier(person, {
      sources: [{ source_id: 's1', url: person.person.github_url, kind: 'github_profile', notes: 'é'.repeat(3000) }],
      public_accounts: Array.from({ length: 10 }, (_, k) => ({
        type: 'other',
        url: `https://acme.example/${'x'.repeat(400)}${k}`,
        source_url: person.person.github_url,
      })),
    });
    const fallback = await agent.save(lock, instructions, minimalPayload(await agent.context(lock)), {
      crawl_dossier: large,
    });
    expect(fallback.value).toMatchObject({ code: 'validation', details: { refusals: 1 } });
    expect((await counts())?.refusals).toBe(1);
    // The pass of a lock that ends well, for comparison.
    await t.people(1);
    const [next] = await agent.next(1, instructions);
    if (next === undefined) throw new Error('served');
    expect((await enrichOne(agent, instructions, next)).isError).toBe(false);
  });
});
