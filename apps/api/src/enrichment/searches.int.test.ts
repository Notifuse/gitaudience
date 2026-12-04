import { countProcessedCapped } from '@gitaudience/db/projects/read';
import { enrichmentViewSchema, personViewSchema, type ServedLock } from '@gitaudience/shared';
import { minimalDossier, minimalPayload } from '@test/fake-agent/agent.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

/**
 * #145, review and research, on the server: the web searches of the
 * dossier (fiche 14, T14.55; fiche 04, T04.31) and a profile without any
 * lead in `save_enrichment` (fiche 15, T15.28). The pure rules are unit
 * tests of packages/shared (T14.30, T15.26, T15.27).
 */

const logs: string[] = [];
let t: EnrichmentTest;
beforeAll(async () => {
  t = await startEnrichmentTest({
    env: { LOG_LEVEL: 'debug' },
    logDestination: { write: (line: string) => void logs.push(line) },
  });
});
afterAll(async () => t.close());
beforeEach(async () => {
  await t.reset();
  logs.length = 0;
});

const superuser = () => t.db.pool('superuser');
const READ_AT = new Date('2026-11-01T00:00:00.000Z');
const issuesSchema = z.object({ issues: z.array(z.object({ path: z.string(), message: z.string() })) });

async function served(n = 1) {
  const agent = await t.agent(await t.token());
  const instructions = await agent.instructions();
  const locks = await agent.next(n, instructions);
  return { agent, instructions, locks };
}

function only<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined || items.length !== 1) throw new Error(`one item expected, ${items.length} found`);
  return item;
}

async function lockOf(lockId: string) {
  const { rows } = await superuser().query<{ status: string; refusals: number }>(
    'SELECT status, refusals FROM locks WHERE lock_id = $1',
    [lockId],
  );
  return rows[0];
}

async function stored(personId: number) {
  const { rows } = await superuser().query<{
    id: number;
    review_state: string;
    server_review: string | null;
    agent_review: string | null;
    flags: string[];
    searches: unknown;
  }>(
    `SELECT id::int, review_state, server_review, agent_review, payload->'flags' AS flags,
            crawl_dossier->'searches' AS searches
       FROM enrichments WHERE person_id = $1 ORDER BY id DESC LIMIT 1`,
    [personId],
  );
  return rows[0];
}

async function personRow(personId: number) {
  const { rows } = await superuser().query<{ enrich_state: string; current: boolean; processed: boolean }>(
    'SELECT enrich_state, current_enrichment_id IS NOT NULL AS current, processed FROM people WHERE id = $1',
    [personId],
  );
  return rows[0];
}

async function get(path: string) {
  const response = await t.api.request('GET', path, { cookie: t.owner });
  const text = await response.text();
  expect(response.status, `${path}: ${text}`).toBe(200);
  return text;
}

const SEARCHES = [
  { query: '"Zz-Lumora" company', used: true },
  { query: '"Zz-Lumora" zz-lumora.example employees', used: false },
];

describe('T14.55 the web searches of the dossier (#145)', () => {
  it('T14.55 crawler_context.limits gives 3 searches; save_dossier keeps them (answer searches: 2) in lock_dossiers, then in enrichments.crawl_dossier', async () => {
    const [person] = await t.people(1, () => ({ login: 'lena' }));
    if (person === undefined) throw new Error('no person');
    const { agent, instructions, locks } = await served();
    const lock = only(locks);
    const profile = await agent.person(lock);
    expect(profile.crawler_context.limits.searches).toBe(3);
    const page = 'https://zz-lumora.example/';
    const deposited = await agent.saveDossier(
      lock,
      minimalDossier(profile, { pages_attempted: [page], searches: SEARCHES }),
    );
    expect(deposited.isError, deposited.text).toBe(false);
    expect(deposited.value.searches).toBe(2);
    const { rows } = await superuser().query<{ searches: unknown }>(
      "SELECT crawl_dossier->'searches' AS searches FROM lock_dossiers WHERE lock_id = $1",
      [lock.lock_id],
    );
    expect(rows[0]?.searches).toEqual(SEARCHES);
    const saved = await agent.save(lock, instructions, minimalPayload(await agent.dossier(lock)));
    expect(saved.isError, saved.text).toBe(false);
    expect((await stored(person.id))?.searches).toEqual(SEARCHES);
  });

  it('T14.55 T20.15 EnrichmentView and PersonView give the searches; get_dossier (whole and context_only), search_people, the list and the export never', async () => {
    const [person] = await t.people(1, () => ({ login: 'lena' }));
    if (person === undefined) throw new Error('no person');
    const { agent, instructions, locks } = await served();
    const lock = only(locks);
    const profile = await agent.person(lock);
    const deposited = await agent.saveDossier(
      lock,
      minimalDossier(profile, { pages_attempted: ['https://zz-lumora.example/'], searches: SEARCHES }),
    );
    expect(deposited.isError, deposited.text).toBe(false);
    const whole = await agent.call('get_dossier', { lock_id: lock.lock_id, decide_capability: lock.decide_capability });
    expect(whole.isError, whole.text).toBe(false);
    expect(whole.text).not.toContain('Zz-Lumora');
    expect(Object.keys(whole.value.crawl_dossier as Record<string, unknown>)).not.toContain('searches');
    const context = await agent.call('get_dossier', {
      lock_id: lock.lock_id,
      decide_capability: lock.decide_capability,
      context_only: true,
    });
    expect(context.text).not.toContain('Zz-Lumora');
    const saved = await agent.save(lock, instructions, minimalPayload(await agent.dossier(lock)));
    expect(saved.isError, saved.text).toBe(false);
    const enrichment = await stored(person.id);
    if (enrichment === undefined) throw new Error('no enrichment');

    const view = enrichmentViewSchema.parse(
      JSON.parse(await get(`/api/projects/${t.slug}/enrichments/${enrichment.id}`)),
    );
    expect(view.dossier?.searches).toEqual(SEARCHES);
    const fiche = personViewSchema.parse(JSON.parse(await get(`/api/projects/${t.slug}/people/${person.id}`)));
    expect(fiche.dossier?.searches).toEqual(SEARCHES);

    const reader = await t.agent(await t.token('read'));
    const search = await reader.call('search_people', {});
    expect(search.isError, search.text).toBe(false);
    expect(search.text).not.toContain('Zz-Lumora');
    for (const path of [`/api/projects/${t.slug}/people`, `/api/projects/${t.slug}/export.csv`]) {
      expect(await get(path), path).not.toContain('Zz-Lumora');
    }
  });

  it('T14.55 T20.15 an enrichment stored without searches (before #145) reads back without them, never as an empty list', async () => {
    const [person] = await t.people(1, () => ({ login: 'lena' }));
    if (person === undefined) throw new Error('no person');
    const { agent, instructions, locks } = await served();
    const lock = only(locks);
    const profile = await agent.person(lock);
    expect((await agent.saveDossier(lock, minimalDossier(profile))).isError).toBe(false);
    expect((await agent.save(lock, instructions, minimalPayload(await agent.dossier(lock)))).isError).toBe(false);
    const enrichment = await stored(person.id);
    if (enrichment === undefined) throw new Error('no enrichment');
    expect(enrichment.searches).toEqual([]);
    await superuser().query("UPDATE enrichments SET crawl_dossier = crawl_dossier - 'searches' WHERE id = $1", [
      enrichment.id,
    ]);
    const view = JSON.parse(await get(`/api/projects/${t.slug}/enrichments/${enrichment.id}`)) as {
      dossier: Record<string, unknown>;
    };
    expect(Object.keys(view.dossier)).not.toContain('searches');
    const fiche = JSON.parse(await get(`/api/projects/${t.slug}/people/${person.id}`)) as {
      dossier: Record<string, unknown>;
    };
    expect(Object.keys(fiche.dossier)).not.toContain('searches');
  });

  it('T14.55 T20.14 an address removed from the person (E21) and written in a query is masked in the views', async () => {
    const [person] = await t.people(1, () => ({ login: 'lena' }));
    if (person === undefined) throw new Error('no person');
    const { agent, instructions, locks } = await served();
    const lock = only(locks);
    const profile = await agent.person(lock);
    const page = 'https://zz-lumora.example/';
    const dossier = minimalDossier(profile, {
      pages_attempted: [page],
      pages_visited: [page],
      sources: [{ source_id: 's1', url: page, kind: 'page', notes: '- Contact lena@zz-lumora.example' }],
      emails: [{ email: 'lena@zz-lumora.example', source_url: page }],
    });
    // A query never holds an email at the input: the address reaches a query only through a stored dossier.
    expect((await agent.saveDossier(lock, dossier)).isError).toBe(false);
    expect((await agent.save(lock, instructions, minimalPayload(await agent.dossier(lock)))).isError).toBe(false);
    const enrichment = await stored(person.id);
    if (enrichment === undefined) throw new Error('no enrichment');
    await superuser().query('UPDATE enrichments SET crawl_dossier = jsonb_set(crawl_dossier, $1, $2) WHERE id = $3', [
      '{searches}',
      JSON.stringify([{ query: 'Zz-Lumora LENA@zz-lumora.example', used: false }]),
      enrichment.id,
    ]);
    const removed = await t.api.request('POST', `/api/projects/${t.slug}/people/${person.id}/emails/remove`, {
      cookie: t.owner,
      body: { email: 'lena@zz-lumora.example' },
    });
    expect(removed.status, await removed.text()).toBe(200);
    for (const path of [
      `/api/projects/${t.slug}/enrichments/${enrichment.id}`,
      `/api/projects/${t.slug}/people/${person.id}`,
    ]) {
      const text = await get(path);
      expect(text.toLowerCase(), path).not.toContain('lena@zz-lumora.example');
      expect(text, path).toContain('Zz-Lumora [email removed]');
    }
  });

  it('T14.55 fallback: a crawl_dossier without searches is refused (validation, counted as a schema refusal); with them, saved', async () => {
    await t.people(1, () => ({ login: 'lena' }));
    const { agent, instructions, locks } = await served();
    const lock = only(locks);
    const profile = await agent.person(lock);
    const context = await agent.withContext(instructions, lock);
    const { searches: _searches, ...old } = minimalDossier(profile);
    const refused = await agent.save(lock, instructions, minimalPayload(context), { crawl_dossier: old });
    expect(refused.value.code).toBe('validation');
    expect(issuesSchema.parse(refused.value.details).issues).toContainEqual({
      path: 'crawl_dossier.searches',
      message: 'expected array',
    });
    expect(await lockOf(lock.lock_id)).toMatchObject({ refusals: 1, status: 'active' });
    const saved = await agent.save(lock, instructions, minimalPayload(context), {
      crawl_dossier: minimalDossier(profile, { searches: [{ query: '"Zz-Lumora" company', used: false }] }),
    });
    expect(saved.isError, saved.text).toBe(false);
  });
});

describe('T04.31 the declared searches (#145, menace 1)', () => {
  function queryIssues(answer: { value: Record<string, unknown> }) {
    expect(answer.value.code).toBe('validation');
    return issuesSchema.parse(answer.value.details).issues;
  }

  it('T04.31 save_dossier refuses a query with the lock_id, the capability in capitals, an email address or http://, at its path, without its value in the answer nor in the logs, never counted; the name of the employer with a bare domain is accepted', async () => {
    await t.people(1, () => ({ login: 'lena' }));
    const { agent, locks } = await served();
    const lock: ServedLock = only(locks);
    const profile = await agent.person(lock);
    const capitals = lock.crawl_capability.toUpperCase();
    for (const query of [
      `Zz-Lumora ${lock.lock_id}`,
      `Zz-Lumora ${capitals}`,
      'Zz-Lumora zz-secret@zz-lumora.example',
      'Zz-Lumora http://zz-lumora.example',
    ]) {
      const refused = await agent.saveDossier(
        lock,
        minimalDossier(profile, {
          searches: [
            { query: '"Zz-Lumora" company', used: false },
            { query, used: false },
          ],
        }),
      );
      const issues = queryIssues(refused);
      expect(
        issues.map((issue) => issue.path),
        query,
      ).toEqual(['crawl_dossier.searches.1.query']);
      expect(refused.text).not.toContain(query);
      expect(refused.text).not.toContain(lock.lock_id);
      expect(refused.text.toLowerCase()).not.toContain(lock.crawl_capability.toLowerCase());
      expect(refused.text).not.toContain('zz-secret');
    }
    const text = logs.join('\n');
    expect(text).not.toContain('Zz-Lumora');
    expect(text).not.toContain('zz-secret');
    expect(text.toLowerCase()).not.toContain(lock.crawl_capability.toLowerCase());
    expect(await lockOf(lock.lock_id)).toMatchObject({ refusals: 0, status: 'active' });
    const accepted = await agent.saveDossier(
      lock,
      minimalDossier(profile, { searches: [{ query: '"Zz-Lumora" zz-lumora.example employees', used: false }] }),
    );
    expect(accepted.isError, accepted.text).toBe(false);
  });

  it('T04.31 in the fallback, a query with the lock_id is refused and counted; the capability is not known there', async () => {
    await t.people(1, () => ({ login: 'lena' }));
    const { agent, instructions, locks } = await served();
    const lock = only(locks);
    const profile = await agent.person(lock);
    const context = await agent.withContext(instructions, lock);
    const refused = await agent.save(lock, instructions, minimalPayload(context), {
      crawl_dossier: minimalDossier(profile, { searches: [{ query: `Zz-Lumora ${lock.lock_id}`, used: false }] }),
    });
    expect(queryIssues(refused).map((issue) => issue.path)).toEqual(['crawl_dossier.searches.0.query']);
    expect(refused.text).not.toContain(lock.lock_id);
    expect(await lockOf(lock.lock_id)).toMatchObject({ refusals: 1, status: 'active' });
    const saved = await agent.save(lock, instructions, minimalPayload(context), {
      crawl_dossier: minimalDossier(profile, {
        searches: [{ query: `Zz-Lumora ${lock.crawl_capability}`, used: false }],
      }),
    });
    expect(saved.isError, saved.text).toBe(false);
  });
});

describe('T15.28 save_enrichment on a profile without any lead (#145)', () => {
  /** Nothing to read: no bio, site, company; its organisations read and none; no repository. */
  async function emptyProfile(personId: number, values: { bio?: string; publicRepos?: number } = {}) {
    await superuser().query(
      'UPDATE people SET bio = $1, public_repos = $2, orgs = $3, orgs_read_at = $4 WHERE id = $5',
      [values.bio ?? null, values.publicRepos ?? 0, [], READ_AT, personId],
    );
  }

  it('T15.28 a payload that asserts something with a low confidence and sparse_profile: ok (E6), current, the person done and counted, agent_review null, the flags kept; with identity_uncertain too: to_review; with a bio, or repositories not read: to_review', async () => {
    const people = await t.people(4, (n) => ({ login: `p${n}` }));
    const [empty, flagged, withBio, unread] = people;
    if (empty === undefined || flagged === undefined || withBio === undefined || unread === undefined)
      throw new Error('no person');
    await emptyProfile(empty.id);
    await emptyProfile(flagged.id);
    await emptyProfile(withBio.id, { bio: 'Building things.' });
    await emptyProfile(unread.id, { publicRepos: 3 });
    const { agent, instructions, locks } = await served(4);
    const answers = new Map<string, unknown>();
    for (const lock of locks) {
      const profile = await agent.person(lock);
      expect((await agent.saveDossier(lock, minimalDossier(profile))).isError).toBe(false);
      const view = await agent.dossier(lock);
      const [first, ...rest] = view.decider_context.profiles;
      if (first === undefined) throw new Error('no profile');
      const payload = minimalPayload(view, {
        profile_scores: Object.fromEntries([
          [String(first.id), { level: 'low' }],
          ...rest.map((profile) => [String(profile.id), { level: 'unknown' }]),
        ]),
        confidence: 'low',
        flags: lock.login === 'p1' ? ['sparse_profile', 'identity_uncertain'] : ['sparse_profile'],
      });
      const answer = await agent.save(lock, instructions, payload);
      expect(answer.isError, answer.text).toBe(false);
      answers.set(lock.login, answer.value.review_state);
    }
    expect(Object.fromEntries(answers)).toEqual({ p0: 'ok', p1: 'to_review', p2: 'to_review', p3: 'to_review' });
    expect(await stored(empty.id)).toMatchObject({
      review_state: 'ok',
      server_review: null,
      agent_review: null,
      flags: ['sparse_profile'],
    });
    expect(await personRow(empty.id)).toEqual({ enrich_state: 'done', current: true, processed: true });
    // Counted in the limit of 500 like any person processed (people.processed is what countProcessedCapped counts).
    const { rows: processed } = await superuser().query<{ n: number }>(
      'SELECT count(*)::int AS n FROM people WHERE project_id = $1 AND processed',
      [t.projectId],
    );
    expect(await countProcessedCapped(t.writer, t.projectId, 10)).toBe(processed[0]?.n);
    expect(await stored(flagged.id)).toMatchObject({
      review_state: 'to_review',
      agent_review: 'flag:identity_uncertain',
    });
    for (const id of [withBio.id, unread.id]) {
      expect(await stored(id)).toMatchObject({
        review_state: 'to_review',
        agent_review: 'low_confidence,flag:sparse_profile',
      });
    }
  });
});
