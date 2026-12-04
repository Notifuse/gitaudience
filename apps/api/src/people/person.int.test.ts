import { createDb } from '@gitaudience/db';
import { recomputeCompanies } from '@gitaudience/db/companies/write';
import { trimExcessSlice } from '@gitaudience/db/enrichment/write';
import { readPersonProjectionSource, readStoredProjections } from '@gitaudience/db/lifecycle/read';
import { applyPersonEvent, recomputeEmployerKeys, writeGithubEmails } from '@gitaudience/db/lifecycle/write';
import { openRun } from '@gitaudience/db/runs/write';
import { type Stargazer, writeOwnRepoLot } from '@gitaudience/db/sync/write';
import { runSeed } from '@gitaudience/fixtures';
import {
  type Config,
  type ConfigDraft,
  DEMO_PROJECT_SLUG,
  type Fact,
  type PersonView,
  personViewSchema,
  projectPerson,
  REMOVED_EMAIL_MASK,
  type StoredCrawlDossier,
  type StoredFactValue,
  type StoredPayload,
} from '@gitaudience/shared';
import {
  makeAudienceStar,
  makeCrawlDossier,
  makeEnrichment,
  makeGithubRepo,
  makeLockDossier,
  makePayload,
  makePerson,
  makePersonEmail,
  makeStar,
  makeStarredRead,
  makeTargetProfileVersion,
  type PersonRow,
} from '@test/factories/index.js';
import { minimalDossier, minimalPayload } from '@test/fake-agent/agent.js';
import { logIn, TEST_ROOT_EMAIL } from '@test/support/api.js';
import { publishV1, putDraft, recomputeJobs, testConfig, testDraftProfiles } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { demoApiSource } from '@test/support/env.js';
import { eventually, RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapApi } from '../entrypoints/api.js';

/**
 * The fiche of a stargazer, server side (fiche 20, v16 step 9, #106 to
 * #109): `PersonView` (facts and their states, company facts « à
 * confirmer », scores of the profiles, emails, dossier, history), the
 * corrections (E15) and the decisions `company_facts`, the removal of an
 * address (E21), suspect (E16), relaunch (E14), exclusion (E20), the notes
 * and the labels, and the rights of each route.
 */

const MEMBER_EMAIL = 'colleague@example.test';
const HOUR = 60 * 60 * 1000;

let t: EnrichmentTest;
let member: string;
let owner: number;
let memberId: number;
const logLines: string[] = [];

const superuser = () => t.db.pool('superuser');
const now = () => t.api.clock.now();
const later = (hours: number) => new Date(now().getTime() + hours * HOUR);

beforeAll(async () => {
  t = await startEnrichmentTest({
    env: { LOG_LEVEL: 'info' },
    logDestination: { write: (line: string) => void logLines.push(line) },
  });
  await superuser().query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(t.api, MEMBER_EMAIL);
  const { rows } = await superuser().query<{ id: number; email: string }>(
    'SELECT id, email FROM members WHERE email IN ($1, $2)',
    [TEST_ROOT_EMAIL, MEMBER_EMAIL],
  );
  owner = rows.find((row) => row.email === TEST_ROOT_EMAIL)?.id ?? 0;
  memberId = rows.find((row) => row.email === MEMBER_EMAIL)?.id ?? 0;
});
afterAll(async () => t.close());
beforeEach(async () => {
  await t.reset({ publish: false });
  await superuser().query('TRUNCATE companies, labels, excluded_people RESTART IDENTITY CASCADE');
  await superuser().query('UPDATE instance_settings SET fixture = NULL');
  await publish();
});

/** « Trouver des clients » with a `list` and a `text` fact of the person (#106): one fact of each type. */
function fullConfig(): Config {
  const config = testConfig();
  const extra: Fact[] = [
    {
      key: 'languages',
      label: 'Languages',
      description: 'The languages the person writes.',
      type: 'list',
      scope: 'person',
    },
    {
      key: 'headline',
      label: 'Headline',
      description: 'What the person says of itself.',
      type: 'text',
      scope: 'person',
    },
  ];
  return { ...config, facts: [...config.facts, ...extra] };
}

async function publish(draft: ConfigDraft = { ...fullConfig(), draft_profiles: testDraftProfiles() }): Promise<void> {
  await publishV1(t.api, t.owner, superuser(), draft);
}

const P = '/api/projects/project-1';

/** A new published version (`POST /api/projects/:slug/config/publish`). */
async function publishNext(config: Config): Promise<void> {
  const draftRevision = await putDraft(t.api, t.owner, { ...config, draft_profiles: [] });
  const response = await t.api.request('POST', `${P}/config/publish`, {
    cookie: t.owner,
    body: { draft_revision: draftRevision },
  });
  expect(response.status, await response.clone().text()).toBe(201);
}

async function profileIds(): Promise<[number, number]> {
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY display_order');
  const [first, second] = rows;
  if (first === undefined || second === undefined) throw new Error('two profiles expected');
  return [first.id, second.id];
}

type Level = 'high' | 'medium' | 'low' | 'unknown';

const choice = (value: string, source = 's1'): StoredFactValue => ({ value, source });
const yesNo = (value: boolean): StoredFactValue => ({ value, source: 's1' });
const text = (value: string): StoredFactValue => ({ value, source: 's1' });
const unknown: StoredFactValue = { value: 'unknown' };
const multi = (...keys: string[]): StoredFactValue => ({
  values: keys.map((key, index) => ({ key, source: `s${index + 1}` })),
});
const texts = (...values: string[]): StoredFactValue => ({
  values: values.map((value, index) => ({ value, source: `s${index + 1}` })),
});

const ACME = { name: 'Acme', domain: 'acme.example', source: 's1' } as const;
const GLOBEX = { name: 'Globex', domain: 'globex.example' } as const;
const INITECH = { name: 'Initech', domain: 'initech.example' } as const;

/** Two pages of Acme, `s1` and `s2`, cited by the values. */
function dossier(overrides: Partial<StoredCrawlDossier> = {}): StoredCrawlDossier {
  return makeCrawlDossier({
    pages_attempted: ['https://acme.example/team', 'https://acme.example/blog'],
    pages_visited: ['https://acme.example/team', 'https://acme.example/blog'],
    sources: [
      { source_id: 's1', url: 'https://acme.example/team', kind: 'page', notes: 'Works at Acme.' },
      { source_id: 's2', url: 'https://acme.example/blog', kind: 'page', notes: 'Writes about Go.' },
    ],
    ...overrides,
  });
}

interface Enrich {
  employer?: StoredPayload['employer'];
  facts?: Record<string, StoredFactValue>;
  scores?: Record<number, Level | { level: Level; reason?: string }>;
  versions?: Record<number, number>;
  dossier?: StoredCrawlDossier;
  summary?: string;
  reviewState?: 'ok' | 'to_review';
  at?: Date;
}

/** An accepted `save_enrichment` (E6 or E7), every profile scored at version 1 unless given. */
async function enrich(personId: number, spec: Enrich = {}) {
  // A person already enriched goes back to `pending` first (E14), as a relaunch does before a new save.
  const { rows } = await superuser().query<{ project_id: number; enrich_state: string }>(
    'SELECT project_id, enrich_state FROM people WHERE id = $1',
    [personId],
  );
  if (rows[0]?.enrich_state !== 'pending') {
    await t.writer.transaction((tx) =>
      applyPersonEvent(tx, new RecordingJobSink(), {
        projectId: rows[0]?.project_id ?? 0,
        personId,
        event: { type: 'relaunched', actor: owner },
        now: spec.at ?? now(),
      }),
    );
  }
  const scores: StoredPayload['profile_scores'] = {};
  for (const [id, score] of Object.entries(spec.scores ?? {})) {
    scores[id] = typeof score === 'string' ? { level: score } : score;
  }
  return makeEnrichment(
    t.writer,
    {
      personId,
      reviewState: spec.reviewState ?? 'ok',
      payload: makePayload({
        employer: spec.employer ?? ACME,
        ...(spec.facts === undefined ? {} : { facts: spec.facts }),
        ...(spec.summary === undefined ? {} : { summary: spec.summary }),
        profile_scores: scores,
      }),
      crawlDossier: spec.dossier ?? dossier(),
      profileVersions: Object.fromEntries(
        Object.keys(spec.scores ?? {}).map((id) => [id, spec.versions?.[Number(id)] ?? 1]),
      ),
    },
    { now: spec.at ?? now() },
  );
}

async function person(values: Parameters<typeof makePerson>[1] = {}): Promise<PersonRow> {
  return makePerson(t.writer, values, { now: now() });
}

async function call(method: string, url: string, body?: unknown, cookie = t.owner) {
  const target = url.startsWith('/api/projects/') ? url : url.replace(/^\/api\//, `${P}/`);
  const response = await t.api.request(method, target, { cookie, ...(body === undefined ? {} : { body }) });
  const raw = await response.text();
  const json = (response.headers.get('content-type') ?? '').includes('application/json');
  return { status: response.status, body: raw === '' || !json ? null : (JSON.parse(raw) as unknown), text: raw };
}

async function view(personId: number, cookie = t.owner): Promise<PersonView> {
  const answer = await call('GET', `/api/people/${personId}`, undefined, cookie);
  expect(answer.status, answer.text).toBe(200);
  return personViewSchema.parse(answer.body);
}

const put = (personId: number, field: string, body: unknown, cookie = t.owner) =>
  call('PUT', `/api/people/${personId}/overrides/${field}`, body, cookie);
const remove = (personId: number, field: string, cookie = t.owner) =>
  call('DELETE', `/api/people/${personId}/overrides/${field}`, undefined, cookie);

async function ok(answer: Promise<{ status: number; text: string }>): Promise<void> {
  const { status, text: raw } = await answer;
  expect(status, raw).toBe(200);
}

async function refused(answer: Promise<{ status: number; body: unknown; text: string }>, code = 'validation') {
  const { status, body, text: raw } = await answer;
  expect(status, raw).toBe(code === 'validation' ? 400 : code === 'forbidden_role' ? 403 : 404);
  expect(body).toMatchObject({ code });
}

interface ValueRow {
  fact_key: string;
  value_norm: string;
  value_display: string;
  position: number;
  employer_key: string | null;
}

async function factRows(personId: number): Promise<ValueRow[]> {
  const { rows } = await superuser().query<ValueRow>(
    `SELECT fact_key, value_norm, value_display, position, employer_key FROM person_fact_values
     WHERE person_id = $1 ORDER BY fact_key, position, value_norm`,
    [personId],
  );
  return rows;
}

const valuesOf = (rows: readonly ValueRow[], key: string) =>
  rows.filter((row) => row.fact_key === key).map((row) => row.value_norm);
const employersOf = (rows: readonly ValueRow[], key: string) =>
  rows.filter((row) => row.fact_key === key).map((row) => row.employer_key);

interface ScoreRow {
  profile_id: number;
  profile_version: number;
  enrichment_id: number | null;
  level: string | null;
  effective_level: string;
  effective_source: string;
  reason: string | null;
  scored_at: Date | null;
}

async function scoreRows(personId: number): Promise<ScoreRow[]> {
  const { rows } = await superuser().query<ScoreRow>(
    `SELECT profile_id, profile_version, enrichment_id::int AS enrichment_id, level, effective_level, effective_source,
       reason, scored_at FROM person_profile_scores WHERE person_id = $1 ORDER BY profile_id`,
    [personId],
  );
  return rows;
}

async function personFacts(personId: number) {
  const { rows } = await superuser().query<{
    employer_key: string | null;
    employer_name: string | null;
    facts: Record<string, unknown>;
    company_facts_pending: boolean;
    enrich_state: string;
  }>(
    'SELECT employer_key, employer_name, facts, company_facts_pending, enrich_state FROM person_facts WHERE person_id = $1',
    [personId],
  );
  return rows[0];
}

async function overridesOf(personId: number): Promise<Record<string, unknown>> {
  const { rows } = await superuser().query<{ overrides: Record<string, unknown> }>(
    'SELECT overrides FROM people WHERE id = $1',
    [personId],
  );
  return rows[0]?.overrides ?? {};
}

async function events(personId: number) {
  const { rows } = await superuser().query<{ kind: string; actor: number | null; detail: unknown }>(
    'SELECT kind, actor, detail FROM person_events WHERE person_id = $1 ORDER BY id',
    [personId],
  );
  return rows;
}

const clearRecompute = () => superuser().query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);

const factOf = (fiche: PersonView, key: string) => {
  const fact = fiche.facts.find((item) => item.key === key);
  if (fact === undefined) throw new Error(`no fact ${key} in the view`);
  return fact;
};

// ---------------------------------------------------------------------------
// Corrections (E15)
// ---------------------------------------------------------------------------

describe('corrections (fiche 20, E15)', () => {
  it('T20.1 a correction wins over a new enrichment for employer, a fact of each type and a profile; its removal gives back the current enrichment', async () => {
    const [p1] = await profileIds();
    const lena = await person();
    await enrich(lena.id, { scores: { [p1]: 'low' } });
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    const corrections: Record<string, unknown> = {
      'facts.decision_maker': true,
      'facts.headline': 'Builds data platforms',
      'facts.seniority': 'lead',
      'facts.roles': ['cto', 'devops'],
      'facts.languages': ['Go', 'Rust'],
    };
    for (const [field, value] of Object.entries(corrections)) await ok(put(lena.id, field, { value }));
    await ok(put(lena.id, `profiles.${p1}`, { level: 'high', reason: 'Leads the platform team.' }));

    // A new current enrichment, other employer, other values, another score: the corrections stay.
    const second = await enrich(lena.id, {
      employer: { name: 'Initech', domain: 'initech.example', source: 's1' },
      facts: {
        ...makePayload().facts,
        decision_maker: yesNo(false),
        headline: text('Writes Java'),
        seniority: choice('junior'),
        roles: multi('backend'),
        languages: texts('Java'),
      },
      scores: { [p1]: 'medium' },
    });
    const rows = await factRows(lena.id);
    expect(valuesOf(rows, 'decision_maker')).toEqual(['true']);
    expect(valuesOf(rows, 'headline')).toEqual(['builds data platforms']);
    expect(valuesOf(rows, 'seniority')).toEqual(['lead']);
    expect(valuesOf(rows, 'roles')).toEqual(['cto', 'devops']);
    expect(valuesOf(rows, 'languages')).toEqual(['go', 'rust']);
    expect(await personFacts(lena.id)).toMatchObject({
      employer_key: 'globex.example',
      employer_name: 'Globex',
      facts: expect.objectContaining({ decision_maker: true, seniority: 'lead', roles: ['cto', 'devops'] }),
    });
    expect(await scoreRows(lena.id)).toEqual([
      expect.objectContaining({
        profile_id: p1,
        level: 'medium',
        effective_level: 'high',
        effective_source: 'override',
        enrichment_id: second.id,
        reason: 'Leads the platform team.',
      }),
    ]);
    const fiche = await view(lena.id);
    expect(fiche.employer).toMatchObject({ name: 'Globex', origin: 'override', by: owner });
    expect(factOf(fiche, 'roles')).toMatchObject({ state: 'known', origin: 'override', by: owner });
    expect(fiche.profiles[0]).toMatchObject({ profileId: p1, level: 'high', origin: 'override', by: owner });

    // Removed: the value of the current enrichment comes back.
    for (const field of ['employer', ...Object.keys(corrections), `profiles.${p1}`]) await ok(remove(lena.id, field));
    const back = await factRows(lena.id);
    expect(valuesOf(back, 'decision_maker')).toEqual(['false']);
    expect(valuesOf(back, 'seniority')).toEqual(['junior']);
    expect(valuesOf(back, 'roles')).toEqual(['backend']);
    expect(valuesOf(back, 'languages')).toEqual(['java']);
    expect((await personFacts(lena.id))?.employer_key).toBe('initech.example');
    expect(await scoreRows(lena.id)).toEqual([
      expect.objectContaining({ profile_id: p1, effective_level: 'medium', effective_source: 'agent' }),
    ]);
    expect(await overridesOf(lena.id)).toEqual({});
  });

  it('T20.1 a profile correction without a score of the agent: its removal deletes the row', async () => {
    const [, p2] = await profileIds();
    const lena = await person();
    await enrich(lena.id);
    await ok(put(lena.id, `profiles.${p2}`, { level: 'medium' }));
    expect(await scoreRows(lena.id)).toEqual([
      expect.objectContaining({ profile_id: p2, level: null, effective_level: 'medium', effective_source: 'override' }),
    ]);
    await ok(remove(lena.id, `profiles.${p2}`));
    expect(await scoreRows(lena.id)).toEqual([]);
  });

  it("T20.1 a fact corrected to 'unknown' (origin override), then removed: the value of the current enrichment", async () => {
    const lena = await person();
    await enrich(lena.id);
    await ok(put(lena.id, 'facts.seniority', { value: 'unknown' }));
    expect(valuesOf(await factRows(lena.id), 'seniority')).toEqual(['unknown']);
    expect(factOf(await view(lena.id), 'seniority')).toMatchObject({ state: 'unknown', origin: 'override' });
    await ok(remove(lena.id, 'facts.seniority'));
    expect(valuesOf(await factRows(lena.id), 'seniority')).toEqual(['senior']);
    expect(factOf(await view(lena.id), 'seniority')).toMatchObject({ state: 'known', origin: 'agent' });
  });

  it('T20.1 the removal of a fact correction without a current enrichment leaves no row for that fact', async () => {
    const lena = await person();
    await ok(put(lena.id, 'facts.seniority', { value: 'mid' }));
    expect(valuesOf(await factRows(lena.id), 'seniority')).toEqual(['mid']);
    await ok(remove(lena.id, 'facts.seniority'));
    expect(await factRows(lena.id)).toEqual([]);
    expect(factOf(await view(lena.id), 'seniority')).toMatchObject({ state: 'not_searched', origin: null });
  });

  it('T20.1 companies.recompute is sent by the setting and the removal of a profile correction and by a change of the name of the employer only (same key); not by a fact of the person', async () => {
    const [p1] = await profileIds();
    const lena = await person();
    await enrich(lena.id, { scores: { [p1]: 'low' } });
    const sends = async (run: () => Promise<void>) => {
      await clearRecompute();
      await run();
      return recomputeJobs(superuser());
    };
    expect(await sends(() => ok(put(lena.id, `profiles.${p1}`, { level: 'high' })))).toBe(1);
    expect(await sends(() => ok(remove(lena.id, `profiles.${p1}`)))).toBe(1);
    expect(
      await sends(() => ok(put(lena.id, 'employer', { value: { name: 'Acme Inc', domain: 'acme.example' } }))),
    ).toBe(1);
    expect((await personFacts(lena.id))?.employer_key).toBe('acme.example');
    expect(await sends(() => ok(put(lena.id, 'facts.seniority', { value: 'lead' })))).toBe(0);
  });

  it('T20.1 person_events overridden and override_removed carry the corrected v16 key, never the value', async () => {
    const [p1] = await profileIds();
    const lena = await person();
    await enrich(lena.id);
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    await ok(put(lena.id, 'facts.headline', { value: 'Secret value' }));
    await ok(put(lena.id, `profiles.${p1}`, { level: 'low', reason: 'A reason' }));
    await ok(put(lena.id, 'company_facts', { decision: 'clear', from_employer_key: 'acme.example' }));
    await ok(remove(lena.id, 'facts.headline'));
    const written = (await events(lena.id)).filter((event) => event.kind.startsWith('overrid'));
    expect(written).toEqual([
      { kind: 'overridden', actor: owner, detail: { field: 'employer' } },
      { kind: 'overridden', actor: owner, detail: { field: 'facts.headline' } },
      { kind: 'overridden', actor: owner, detail: { field: `profiles.${p1}` } },
      { kind: 'overridden', actor: owner, detail: { field: 'company_facts' } },
      { kind: 'override_removed', actor: owner, detail: { field: 'facts.headline' } },
    ]);
    expect(JSON.stringify(written)).not.toContain('Secret');
  });

  it('T20.1 the stored corrections carry their author and date, set by the server', async () => {
    const lena = await person();
    await enrich(lena.id);
    t.api.clock.set(later(1));
    await ok(put(lena.id, 'facts.seniority', { value: 'lead' }));
    expect(await overridesOf(lena.id)).toEqual({
      'facts.seniority': { value: 'lead', by: owner, at: now().toISOString() },
    });
  });
});

describe('the checks of a correction (fiche 20, T20.9)', () => {
  it('T20.9 a key, an option or a value outside the published fact, a profile archived or unknown, a reason of 201 characters, an invalid employer, a company fact without employer → validation, nothing written', async () => {
    const [p1, p2] = await profileIds();
    await superuser().query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [p2, now()]);
    const lena = await person();
    await enrich(lena.id);
    const bare = await person();
    const elevenRoles = [
      'founder',
      'cto',
      'backend',
      'frontend',
      'fullstack',
      'devops',
      'data',
      'product',
      'devrel',
      'marketing',
      'agency',
    ];
    const cases: Array<[number, string, unknown]> = [
      [lena.id, 'facts.nope', { value: true }],
      [lena.id, 'facts.seniority', { value: 'wizard' }],
      [lena.id, 'facts.headline', { value: true }],
      [lena.id, 'facts.headline', { value: 'two\nlines' }],
      [lena.id, 'facts.roles', { value: ['cto', 'cto'] }],
      [lena.id, 'facts.roles', { value: elevenRoles }],
      [lena.id, 'facts.languages', { value: ['a', 'b', 'c', 'd', 'e', 'f'] }],
      [lena.id, 'facts.languages', { value: ['Go', ' go '] }],
      [lena.id, 'facts.headline', { value: 'Unknown' }],
      [lena.id, 'facts.headline', { value: '  unknown ' }],
      [lena.id, 'facts.languages', { value: ['Go', ' Unknown '] }],
      [lena.id, 'facts.headline', { value: 'ok', extra: 1 }],
      [lena.id, `profiles.${p2}`, { level: 'high' }],
      [lena.id, 'profiles.999999', { level: 'high' }],
      [lena.id, `profiles.${p1}`, { level: 'high', reason: 'x'.repeat(201) }],
      [lena.id, `profiles.${p1}`, { level: 'great' }],
      [lena.id, 'employer', { value: { name: 'Two\nlines', domain: null } }],
      [lena.id, 'employer', { value: { name: 'Acme', domain: 'not a host' } }],
      [lena.id, 'role', { value: 'cto' }],
      [lena.id, 'legacy', { value: {} }],
      [lena.id, 'signals.x', { value: true }],
      [bare.id, 'facts.company_size', { value: '11-50' }],
    ];
    const before = await events(lena.id);
    for (const [id, field, body] of cases) await refused(put(id, field, body));
    expect(await overridesOf(lena.id)).toEqual({});
    expect(await overridesOf(bare.id)).toEqual({});
    expect(await events(lena.id)).toEqual(before);
  });

  it('T20.9 removing an absent correction, or any correction of a key that is not correctable → validation', async () => {
    const lena = await person();
    await enrich(lena.id);
    await refused(remove(lena.id, 'facts.seniority'));
    await refused(remove(lena.id, 'employer'));
    await refused(remove(lena.id, 'tags'));
  });

  it('T20.9 without a published configuration, every correction is refused (validation), the fixed fields included', async () => {
    await t.reset({ publish: false });
    const lena = await person();
    await refused(put(lena.id, 'employer', { value: GLOBEX }));
    await refused(put(lena.id, 'facts.seniority', { value: 'lead' }));
    expect(await overridesOf(lena.id)).toEqual({});
  });

  it('T20.9 a person that does not exist → not_found; an id that is not a positive int32 → validation', async () => {
    await refused(call('GET', '/api/people/999999'), 'not_found');
    await refused(put(999_999, 'facts.seniority', { value: 'lead' }), 'not_found');
    for (const id of ['0', '-1', 'abc', '2147483648']) await refused(call('GET', `/api/people/${id}`));
  });

  it('T20.9 the fiche shows a removed option « (retiré) » with the label of the latest version that holds it', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: { ...makePayload().facts, roles: multi('student', 'backend') } });
    const v1 = fullConfig();
    const renamed: Config = {
      ...v1,
      facts: v1.facts.map((fact) =>
        fact.key === 'roles'
          ? {
              ...fact,
              options: (fact.options ?? []).map((o) => (o.key === 'student' ? { ...o, label: 'Learner' } : o)),
            }
          : fact,
      ),
    };
    await publishNext(renamed);
    const without: Config = {
      ...renamed,
      facts: renamed.facts.map((fact) =>
        fact.key === 'roles' ? { ...fact, options: (fact.options ?? []).filter((o) => o.key !== 'student') } : fact,
      ),
    };
    await publishNext(without);
    expect(factOf(await view(lena.id), 'roles').values).toEqual([
      expect.objectContaining({ value: 'student', display: 'Learner', removed: true, pending: false }),
      expect.objectContaining({ value: 'backend', display: 'Backend developer', removed: false }),
    ]);
    // The correction offers only the published options.
    await refused(put(lena.id, 'facts.roles', { value: ['student'] }));
  });
});

// ---------------------------------------------------------------------------
// PersonView: facts, profiles
// ---------------------------------------------------------------------------

describe('the facts of PersonView (fiche 20, T20.10)', () => {
  it('T20.10 known with the sourceId of each value, unknown, not_searched for a fact added after the current enrichment; a fact removed absent; a multi and a list in their order', async () => {
    const lena = await person();
    await enrich(lena.id, {
      facts: {
        ...makePayload().facts,
        roles: multi('cto', 'backend'),
        languages: texts('Rust', 'Go'),
        headline: text('Builds  platforms'),
        decision_maker: unknown,
        blog_or_talks: yesNo(true),
      },
    });
    const v1 = fullConfig();
    await publishNext({
      ...v1,
      facts: [
        ...v1.facts.filter((fact) => fact.key !== 'blog_or_talks'),
        { key: 'uses_k8s', label: 'Uses Kubernetes', description: 'Runs Kubernetes.', type: 'bool', scope: 'person' },
      ],
    });
    const fiche = await view(lena.id);
    expect(fiche.facts.map((fact) => fact.key)).not.toContain('blog_or_talks');
    expect(fiche.facts.at(-1)).toMatchObject({ key: 'uses_k8s', state: 'not_searched', origin: null });
    expect(factOf(fiche, 'roles')).toMatchObject({
      label: 'Roles',
      type: 'multi',
      scope: 'person',
      state: 'known',
      origin: 'agent',
      values: [
        { value: 'cto', display: 'CTO / tech lead', sourceId: 's1', removed: false, pending: false },
        { value: 'backend', display: 'Backend developer', sourceId: 's2', removed: false, pending: false },
      ],
    });
    expect(factOf(fiche, 'languages').values?.map((value) => [value.display, value.sourceId])).toEqual([
      ['Rust', 's1'],
      ['Go', 's2'],
    ]);
    expect(factOf(fiche, 'headline').values).toEqual([
      { value: 'Builds platforms', display: 'Builds platforms', sourceId: 's1', removed: false, pending: false },
    ]);
    expect(factOf(fiche, 'seniority').values).toEqual([
      { value: 'senior', display: 'Senior', sourceId: 's1', removed: false, pending: false },
    ]);
    expect(factOf(fiche, 'decision_maker')).toMatchObject({ state: 'unknown', origin: 'agent' });
    expect(factOf(fiche, 'company_size')).toMatchObject({ scope: 'company', state: 'known' });
    expect(fiche.employer).toEqual({
      name: 'Acme',
      domain: 'acme.example',
      companyKey: null,
      origin: 'agent',
      sourceId: 's1',
    });
  });

  it('T20.10 without a current enrichment, only the corrected facts have a value', async () => {
    const lena = await person();
    await ok(put(lena.id, 'facts.seniority', { value: 'mid' }));
    const fiche = await view(lena.id);
    expect(fiche.currentEnrichmentId).toBeNull();
    expect(fiche.employer).toBe('unknown');
    expect(fiche.facts.filter((fact) => fact.state !== 'not_searched').map((fact) => fact.key)).toEqual(['seniority']);
    expect(factOf(fiche, 'seniority')).toMatchObject({
      state: 'known',
      origin: 'override',
      by: owner,
      values: [{ value: 'mid', display: 'Mid-level', removed: false, pending: false }],
    });
    expect(factOf(fiche, 'roles')).toMatchObject({ state: 'not_searched', origin: null });
  });

  it('T20.10 the employer links to its company only when a row companies has its key', async () => {
    const lena = await person();
    await enrich(lena.id);
    await t.writer.transaction((tx) => recomputeCompanies(tx, lena.projectId, now()));
    expect(await view(lena.id)).toMatchObject({ employer: { name: 'Acme', companyKey: 'acme.example' } });
  });
});

describe('the scores of the target profiles in PersonView (fiche 20, T20.11)', () => {
  it('T20.11 up to date, then « à recalculer » after a new version of the profile (a score of the agent)', async () => {
    const [p1, p2] = await profileIds();
    const lena = await person();
    await enrich(lena.id, { scores: { [p1]: { level: 'high', reason: 'A CTO.' }, [p2]: 'low' } });
    let fiche = await view(lena.id);
    expect(fiche.profiles).toEqual([
      expect.objectContaining({ profileId: p1, level: 'high', reason: 'A CTO.', origin: 'agent', stale: false }),
      expect.objectContaining({ profileId: p2, level: 'low', origin: 'agent', stale: false }),
    ]);
    expect(fiche.profiles[0]?.scoredAt).not.toBeNull();
    await makeTargetProfileVersion(t.writer, p1, { description: 'Founders and CTOs, edited.' });
    fiche = await view(lena.id);
    expect(fiche.profiles.map((profile) => profile.stale)).toEqual([true, false]);
  });

  it('T20.11 a correction keeps its profile_version: « profil modifié depuis », even after a new score of the agent', async () => {
    const [p1] = await profileIds();
    const lena = await person();
    await enrich(lena.id, { scores: { [p1]: 'low' } });
    await ok(put(lena.id, `profiles.${p1}`, { level: 'high', reason: null }));
    expect(await overridesOf(lena.id)).toMatchObject({ [`profiles.${p1}`]: { profile_version: 1 } });
    await makeTargetProfileVersion(t.writer, p1, { description: 'Edited.' });
    await enrich(lena.id, { scores: { [p1]: 'medium' }, versions: { [p1]: 2 } });
    expect((await view(lena.id)).profiles[0]).toMatchObject({ level: 'high', origin: 'override', stale: true });
    expect((await scoreRows(lena.id))[0]).toMatchObject({ profile_version: 1, level: 'medium' });
  });

  it('T20.11 a correction without a reason (null) is accepted for each level', async () => {
    const [p1] = await profileIds();
    const lena = await person();
    for (const level of ['high', 'medium', 'low', 'unknown']) {
      await ok(put(lena.id, `profiles.${p1}`, { level, reason: null }));
      expect((await view(lena.id)).profiles[0]).toMatchObject({ level, reason: null, origin: 'override' });
    }
    await ok(put(lena.id, `profiles.${p1}`, { level: 'low' }));
  });

  it('T20.11 a correction before any score creates the row (raw score, enrichment_id and scored_at null)', async () => {
    const [, p2] = await profileIds();
    const lena = await person();
    await ok(put(lena.id, `profiles.${p2}`, { level: 'medium', reason: 'Runs an agency.' }));
    expect(await scoreRows(lena.id)).toEqual([
      {
        profile_id: p2,
        profile_version: 1,
        enrichment_id: null,
        level: null,
        effective_level: 'medium',
        effective_source: 'override',
        reason: 'Runs an agency.',
        scored_at: null,
      },
    ]);
    expect((await view(lena.id)).profiles[1]).toMatchObject({ level: 'medium', scoredAt: null, origin: 'override' });
  });

  it('T20.11 the score of an archived profile is absent from the view and kept in the base; a profile without score is « non noté »', async () => {
    const [p1, p2] = await profileIds();
    const lena = await person();
    await enrich(lena.id, { scores: { [p2]: 'high' } });
    let fiche = await view(lena.id);
    expect(fiche.profiles[0]).toEqual({
      profileId: p1,
      name: 'Founders and CTOs of small companies',
      level: null,
      reason: null,
      origin: null,
      scoredAt: null,
      stale: false,
    });
    await superuser().query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [p2, now()]);
    fiche = await view(lena.id);
    expect(fiche.profiles.map((profile) => profile.profileId)).toEqual([p1]);
    expect((await scoreRows(lena.id)).map((row) => row.profile_id)).toEqual([p2]);
  });
});

// ---------------------------------------------------------------------------
// Company facts and decisions of employer
// ---------------------------------------------------------------------------

describe('company facts and the decisions of employer (fiche 20, model §4.6, T20.12)', () => {
  const company = (size: string, industry = 'saas') => ({
    ...makePayload().facts,
    company_size: choice(size),
    industry: choice(industry),
  });

  it('T20.12 a correction of a company fact records the effective employer_key and the identity of its employer', async () => {
    const lena = await person();
    await enrich(lena.id);
    await ok(put(lena.id, 'facts.company_size', { value: '11-50' }));
    expect(await overridesOf(lena.id)).toMatchObject({
      'facts.company_size': {
        value: '11-50',
        employer_key: 'acme.example',
        employer: { name: 'Acme', domain: 'acme.example' },
      },
    });
    expect(employersOf(await factRows(lena.id), 'company_size')).toEqual(['acme.example']);
  });

  it('T20.12 a company value without a key, the effective employer not known: not shown, the fact unknown (an identity null is never the same)', async () => {
    const lena = await person();
    // A company fact asserted with employer = 'unknown' (company_fact_without_employer): a row without key, of an
    // employer not known, while the effective employer is not known either.
    await enrich(lena.id, { employer: 'unknown', facts: company('11-50'), reviewState: 'to_review' });
    const { rows: made } = await superuser().query<{ id: number }>(
      'SELECT id::int FROM enrichments WHERE person_id = $1',
      [lena.id],
    );
    const [enrichment] = made;
    await t.writer.transaction(async (tx) => {
      await applyPersonEvent(tx, new RecordingJobSink(), {
        projectId: lena.projectId,
        personId: lena.id,
        event: { type: 'review_validated', enrichmentId: enrichment?.id ?? 0, actor: owner },
        now: now(),
      });
    });
    expect(employersOf(await factRows(lena.id), 'company_size')).toEqual([null]);
    const fact = (await view(lena.id)).facts.find((item) => item.key === 'company_size');
    expect(fact).toMatchObject({ state: 'unknown', values: [] });
  });

  it('T20.12 the employer corrected from A to B: the values of A « à confirmer », out of the vote; confirm gives them to B', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: company('51-200') });
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    expect((await personFacts(lena.id))?.company_facts_pending).toBe(true);
    let fiche = await view(lena.id);
    expect(fiche.companyFactsPending).toEqual({ pending: true, employers: [{ key: 'acme.example', name: 'Acme' }] });
    expect(factOf(fiche, 'company_size')).toMatchObject({
      state: 'unknown',
      values: [{ value: '51-200', pending: true, fromEmployerKey: 'acme.example' }],
    });
    await t.writer.transaction((tx) => recomputeCompanies(tx, lena.projectId, now()));
    const { rows: votes } = await superuser().query<{ key: string; facts: unknown }>(
      `SELECT key, facts FROM companies WHERE key = 'globex.example'`,
    );
    expect(JSON.stringify(votes)).not.toContain('51-200');

    await clearRecompute();
    await ok(put(lena.id, 'company_facts', { decision: 'confirm', from_employer_key: 'acme.example' }));
    expect(await recomputeJobs(superuser())).toBe(1);
    expect((await personFacts(lena.id))?.company_facts_pending).toBe(false);
    expect(employersOf(await factRows(lena.id), 'company_size')).toEqual(['globex.example']);
    expect((await overridesOf(lena.id)).company_facts).toEqual([
      {
        decision: 'confirm',
        from_employer_key: 'acme.example',
        from_employers: [{ name: 'Acme', domain: 'acme.example' }],
        to_employer_key: 'globex.example',
        to_employer: GLOBEX,
        by: owner,
        at: now().toISOString(),
      },
    ]);
    fiche = await view(lena.id);
    expect(fiche.companyFactsPending).toEqual({ pending: false, employers: [] });
    expect(factOf(fiche, 'company_size')).toMatchObject({
      state: 'known',
      values: [{ value: '51-200', pending: false }],
    });
  });

  it('T20.12 clear gives one row unknown per company fact concerned: unknown in PersonView, never not_searched', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: { ...company('51-200'), competitor_tool: texts('Zapier', 'Make') } });
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    await ok(put(lena.id, 'company_facts', { decision: 'clear', from_employer_key: 'acme.example' }));
    const rows = await factRows(lena.id);
    for (const key of ['company_size', 'industry', 'competitor_tool']) {
      expect(valuesOf(rows, key), key).toEqual(['unknown']);
      expect(employersOf(rows, key), key).toEqual(['globex.example']);
    }
    const fiche = await view(lena.id);
    expect(factOf(fiche, 'company_size')).toMatchObject({ state: 'unknown' });
    expect(factOf(fiche, 'competitor_tool')).toMatchObject({ state: 'unknown' });
    expect((await personFacts(lena.id))?.company_facts_pending).toBe(false);
  });

  it('T20.12 two changes A → B → C with two confirm are replayed in their order by a rebuild of the projections', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: company('51-200') });
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    t.api.clock.set(later(1));
    await ok(put(lena.id, 'company_facts', { decision: 'confirm', from_employer_key: 'acme.example' }));
    t.api.clock.set(later(1));
    await ok(put(lena.id, 'employer', { value: INITECH }));
    t.api.clock.set(later(1));
    await ok(put(lena.id, 'company_facts', { decision: 'confirm', from_employer_key: 'globex.example' }));
    expect(employersOf(await factRows(lena.id), 'company_size')).toEqual(['initech.example']);
    const source = await readPersonProjectionSource(t.writer, lena.id);
    if (source === null) throw new Error('no person');
    const rebuilt = projectPerson(source);
    const stored = await readStoredProjections(t.writer, lena.id);
    expect(stored.factValues).toEqual(
      rebuilt.factValues.map(({ factKey, factType, scope, valueNorm, valueDisplay, position, employerKey }) => ({
        factKey,
        factType,
        scope,
        valueNorm,
        valueDisplay,
        position,
        employerKey,
      })),
    );
  });

  it('T20.12 a from_employer_key without a value « à confirmer », and a removal of company_facts → validation', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: company('51-200') });
    await refused(put(lena.id, 'company_facts', { decision: 'confirm', from_employer_key: 'acme.example' }));
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    await refused(put(lena.id, 'company_facts', { decision: 'confirm', from_employer_key: 'other.example' }));
    await refused(put(lena.id, 'company_facts', { decision: 'maybe', from_employer_key: 'acme.example' }));
    await ok(put(lena.id, 'company_facts', { decision: 'confirm', from_employer_key: 'acme.example' }));
    await refused(remove(lena.id, 'company_facts'));
    expect((await overridesOf(lena.id)).company_facts).toHaveLength(1);
  });

  it('T20.12 an enrichment become current with the employer B replaces the values « à confirmer »', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: company('51-200') });
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    await enrich(lena.id, { employer: { ...GLOBEX, source: 's1' }, facts: company('11-50', 'fintech') });
    const rows = await factRows(lena.id);
    expect(valuesOf(rows, 'company_size')).toEqual(['11-50']);
    expect(employersOf(rows, 'company_size')).toEqual(['globex.example']);
    expect((await personFacts(lena.id))?.company_facts_pending).toBe(false);
  });

  it('T20.12 the removal of the correction employer that brings back unknown, a company value left: confirm → validation, clear accepted (to_employer_key null)', async () => {
    const lena = await person();
    await enrich(lena.id, { employer: 'unknown', facts: { ...makePayload().facts, company_size: unknown } });
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    await ok(put(lena.id, 'facts.company_size', { value: '11-50' }));
    await ok(remove(lena.id, 'employer'));
    expect((await personFacts(lena.id))?.company_facts_pending).toBe(true);
    await refused(put(lena.id, 'company_facts', { decision: 'confirm', from_employer_key: 'globex.example' }));
    await ok(put(lena.id, 'company_facts', { decision: 'clear', from_employer_key: 'globex.example' }));
    expect((await overridesOf(lena.id)).company_facts).toEqual([
      expect.objectContaining({ decision: 'clear', to_employer_key: null, to_employer: null }),
    ]);
    const rows = await factRows(lena.id);
    expect(valuesOf(rows, 'company_size')).toEqual(['unknown']);
    expect(employersOf(rows, 'company_size')).toEqual([null]);
    expect((await personFacts(lena.id))?.company_facts_pending).toBe(false);
  });

  it('T20.12 a new current enrichment from A to B while a correction of a company fact has employer_key A: the correction « à confirmer », no vote for B', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: company('51-200') });
    await ok(put(lena.id, 'facts.company_size', { value: '1' }));
    await enrich(lena.id, { employer: { ...GLOBEX, source: 's1' }, facts: company('11-50') });
    const rows = await factRows(lena.id);
    expect(valuesOf(rows, 'company_size')).toEqual(['1']);
    expect(employersOf(rows, 'company_size')).toEqual(['acme.example']);
    expect((await personFacts(lena.id))?.company_facts_pending).toBe(true);
    expect(factOf(await view(lena.id), 'company_size')).toMatchObject({
      state: 'unknown',
      values: [{ value: '1', pending: true, fromEmployerKey: 'acme.example' }],
    });
  });

  it('T20.12 a decision concerns the values observed before it: back at A after a clear of A, the values seen before stay erased, a correction set after the decision and a newer enrichment at A stay', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: { ...company('51-200'), competitor_tool: texts('Zapier') } });
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    t.api.clock.set(later(1));
    await ok(put(lena.id, 'company_facts', { decision: 'clear', from_employer_key: 'acme.example' }));
    // Back at A (the correction of the employer removed): the values of A seen before the clear stay erased.
    t.api.clock.set(later(1));
    await ok(remove(lena.id, 'employer'));
    let rows = await factRows(lena.id);
    expect(valuesOf(rows, 'company_size')).toEqual(['unknown']);
    expect(valuesOf(rows, 'competitor_tool')).toEqual(['unknown']);
    // A correction of a company fact at A, set after the decision: it stays.
    t.api.clock.set(later(1));
    await ok(put(lena.id, 'facts.industry', { value: 'fintech' }));
    rows = await factRows(lena.id);
    expect(valuesOf(rows, 'industry')).toEqual(['fintech']);
    expect(employersOf(rows, 'industry')).toEqual(['acme.example']);
    expect(factOf(await view(lena.id), 'industry')).toMatchObject({ state: 'known', origin: 'override' });
    // A newer enrichment at A: its values stay too.
    await enrich(lena.id, { facts: { ...company('201-1000'), competitor_tool: unknown }, at: later(1) });
    rows = await factRows(lena.id);
    expect(valuesOf(rows, 'company_size')).toEqual(['201-1000']);
    expect(employersOf(rows, 'company_size')).toEqual(['acme.example']);
    expect(valuesOf(rows, 'industry')).toEqual(['fintech']);
  });

  it('T20.12 the identity of the earlier employer of a decision is the one of the values it concerns, not another identity of the same key', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: { ...company('51-200'), company_size: unknown, industry: unknown } });
    const holdings = { name: 'Acme Holdings', domain: 'acme.example' };
    await ok(put(lena.id, 'employer', { value: holdings }));
    await ok(put(lena.id, 'facts.company_size', { value: '11-50' }));
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    await ok(put(lena.id, 'company_facts', { decision: 'clear', from_employer_key: 'acme.example' }));
    expect((await overridesOf(lena.id)).company_facts).toEqual([
      expect.objectContaining({ from_employers: [holdings] }),
    ]);
  });

  it('T20.12 a decision keeps every identity of the values it concerns: a key split by a new EMPLOYER_KEY_VERSION still replays on all of them', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: { ...company('51-200'), industry: unknown } });
    const holdings = { name: 'Acme Holdings', domain: 'acme.example' };
    await ok(put(lena.id, 'employer', { value: holdings }));
    await ok(put(lena.id, 'facts.industry', { value: 'fintech' }));
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    await ok(put(lena.id, 'company_facts', { decision: 'clear', from_employer_key: 'acme.example' }));
    const [decision] = (await overridesOf(lena.id)).company_facts as Array<{ from_employers: unknown[] }>;
    expect(decision?.from_employers).toEqual(
      expect.arrayContaining([{ name: 'Acme', domain: 'acme.example' }, holdings]),
    );
    expect(decision?.from_employers).toHaveLength(2);
    // A new key function: by the name only, Acme and Acme Holdings no longer share a key.
    const byName = (employer: { name: string } | null) =>
      employer === null ? null : `name:${employer.name.toLowerCase()}`;
    try {
      await recomputeEmployerKeys(t.writer, () => new RecordingJobSink(), { now: now(), version: 99, keyOf: byName });
      const rows = await factRows(lena.id);
      expect(valuesOf(rows, 'company_size')).toEqual(['unknown']);
      expect(valuesOf(rows, 'industry')).toEqual(['unknown']);
    } finally {
      await recomputeEmployerKeys(t.writer, () => new RecordingJobSink(), { now: now() });
    }
  });

  it('T20.12 in the fiche, a company value without key counts for the employer without key only when their identities are the same', async () => {
    const lena = await person();
    await enrich(lena.id, { employer: { name: '...', domain: null, source: 's1' }, facts: company('51-200') });
    expect(factOf(await view(lena.id), 'company_size')).toMatchObject({ state: 'known' });
    await ok(put(lena.id, 'employer', { value: { name: '!!!', domain: null } }));
    expect((await personFacts(lena.id))?.employer_key).toBeNull();
    expect(factOf(await view(lena.id), 'company_size')).toMatchObject({ state: 'unknown', values: [] });
  });

  it('T20.12 after a confirm of A to B, a newer observation of A stays at A', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: company('51-200') });
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    t.api.clock.set(later(1));
    await ok(put(lena.id, 'company_facts', { decision: 'confirm', from_employer_key: 'acme.example' }));
    await enrich(lena.id, { facts: company('201-1000'), at: later(1) });
    const rows = await factRows(lena.id);
    expect(valuesOf(rows, 'company_size')).toEqual(['201-1000']);
    expect(employersOf(rows, 'company_size')).toEqual(['acme.example']);
    expect((await personFacts(lena.id))?.company_facts_pending).toBe(true);
  });

  it('T20.12 a confirm toward a known employer without key: the values move to it, without employer_key, counted for no company', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: company('51-200') });
    await ok(put(lena.id, 'employer', { value: { name: '...', domain: null } }));
    expect((await personFacts(lena.id))?.employer_key).toBeNull();
    await ok(put(lena.id, 'company_facts', { decision: 'confirm', from_employer_key: 'acme.example' }));
    expect((await overridesOf(lena.id)).company_facts).toEqual([
      expect.objectContaining({ to_employer_key: null, to_employer: { name: '...', domain: null } }),
    ]);
    expect(employersOf(await factRows(lena.id), 'company_size')).toEqual([null]);
    expect((await personFacts(lena.id))?.company_facts_pending).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Emails (E21)
// ---------------------------------------------------------------------------

describe('the emails of the fiche and their removal (fiche 20, #109, E21, T20.14)', () => {
  const LENA = 'lena@acme.example';

  it('T20.14 the addresses in their order (GitHub first, then first_seen_at, then email_norm), with their provenance; one row for GitHub and a page', async () => {
    const lena = await person();
    const base = now().getTime();
    await makePersonEmail(t.writer, {
      personId: lena.id,
      emailNorm: 'z@acme.example',
      fromGithub: false,
      crawlSourceUrl: 'https://acme.example/z',
      firstSeenAt: new Date(base - 3 * HOUR),
    });
    await makePersonEmail(t.writer, {
      personId: lena.id,
      emailNorm: 'b@acme.example',
      fromGithub: false,
      crawlSourceUrl: 'https://acme.example/b',
      firstSeenAt: new Date(base - 2 * HOUR),
    });
    await makePersonEmail(t.writer, {
      personId: lena.id,
      emailNorm: 'a@acme.example',
      fromGithub: false,
      crawlSourceUrl: 'https://acme.example/a',
      firstSeenAt: new Date(base - 2 * HOUR),
    });
    await makePersonEmail(t.writer, {
      personId: lena.id,
      emailNorm: LENA,
      fromGithub: true,
      crawlSourceUrl: 'https://acme.example/team',
      firstSeenAt: new Date(base - HOUR),
    });
    const fiche = await view(lena.id);
    expect(fiche.emails).toEqual([
      {
        email: LENA,
        fromGithub: true,
        sourceUrl: 'https://acme.example/team',
        firstSeenAt: new Date(base - HOUR).toISOString(),
      },
      expect.objectContaining({ email: 'z@acme.example', fromGithub: false }),
      expect.objectContaining({ email: 'a@acme.example' }),
      expect.objectContaining({ email: 'b@acme.example' }),
    ]);
  });

  it('T20.14 the removal by the owner: removed_by and removed_at, the address absent from PersonView and the export; E21 writes email_removed ({} by the owner) without changing the state, person_facts nor sending companies.recompute', async () => {
    const lena = await person({ login: 'lena' });
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: LENA });
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: 'ops@acme.example' });
    await enrich(lena.id);
    const before = await personFacts(lena.id);
    await clearRecompute();
    logLines.length = 0;
    const answer = await call('POST', `/api/people/${lena.id}/emails/remove`, { email: 'Lena@Acme.example' });
    expect(answer.status, answer.text).toBe(200);
    const fiche = personViewSchema.parse(answer.body);
    expect(fiche.emails.map((email) => email.email)).toEqual(['ops@acme.example']);
    expect(logLines.join('')).toContain(`${P}/people/${lena.id}/emails/remove`);
    expect(logLines.join('')).not.toMatch(/lena(@|%40)acme/i);
    const { rows } = await superuser().query<{ removed_by: number | null; removed_at: Date | null }>(
      'SELECT removed_by, removed_at FROM person_emails WHERE person_id = $1 AND email_norm = $2',
      [lena.id, LENA],
    );
    expect(rows).toEqual([{ removed_by: owner, removed_at: now() }]);
    expect(await personFacts(lena.id)).toEqual(before);
    expect(await recomputeJobs(superuser())).toBe(0);
    const written = (await events(lena.id)).filter((event) => event.kind === 'email_removed');
    expect(written).toEqual([{ kind: 'email_removed', actor: owner, detail: {} }]);
    expect(JSON.stringify(await events(lena.id))).not.toContain('lena@');
    expect(fiche.history.find((entry) => entry.kind === 'email_removed')).toMatchObject({ actor: owner, detail: {} });
    const csv = await call('GET', '/api/export.csv?emails=true');
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('ops@acme.example');
    expect(csv.text.toLowerCase()).not.toContain(LENA);
  });

  it('T20.14 neither a new enrichment whose dossier holds it, nor the validation of a « à revoir » that holds it, nor the sync (GitHub address) create it again', async () => {
    const lena = await person({ email: LENA });
    await t.writer.transaction((tx) =>
      writeGithubEmails(tx, lena.projectId, [{ personId: lena.id, before: null, after: LENA }], now()),
    );
    await enrich(lena.id);
    await ok(call('POST', `/api/people/${lena.id}/emails/remove`, { email: LENA }));
    const withAddress = dossier({ emails: [{ email: 'LENA@acme.example', source_url: 'https://acme.example/team' }] });
    await enrich(lena.id, { dossier: withAddress });
    const review = await enrich(lena.id, { dossier: withAddress, reviewState: 'to_review' });
    await ok(call('POST', `/api/enrichments/${review.id}/validate`));
    await t.writer.transaction(async (tx) => {
      await writeGithubEmails(tx, lena.projectId, [{ personId: lena.id, before: LENA, after: null }], now());
      await writeGithubEmails(tx, lena.projectId, [{ personId: lena.id, before: null, after: LENA }], now());
    });
    const { rows } = await superuser().query<{ removed_at: Date | null }>(
      'SELECT removed_at FROM person_emails WHERE person_id = $1',
      [lena.id],
    );
    expect(rows.map((row) => row.removed_at)).toEqual([expect.any(Date)]);
    expect((await view(lena.id)).emails).toEqual([]);
  });

  it('T20.14 an address unknown, empty or of more than 254 characters → validation; already removed → 200 without a write nor an event', async () => {
    const lena = await person();
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: LENA });
    const path = `/api/people/${lena.id}/emails/remove`;
    await refused(call('POST', path, { email: 'other@acme.example' }));
    await refused(call('POST', path, { email: '' }));
    await refused(call('POST', path, { email: `${'a'.repeat(250)}@acme.example` }));
    await refused(call('POST', path, {}));
    await ok(call('POST', path, { email: LENA }));
    const first = await events(lena.id);
    t.api.clock.set(later(1));
    await ok(call('POST', path, { email: LENA }));
    expect(await events(lena.id)).toEqual(first);
    const { rows } = await superuser().query<{ removed_at: Date }>(
      'SELECT removed_at FROM person_emails WHERE person_id = $1',
      [lena.id],
    );
    expect(rows[0]?.removed_at.getTime()).toBeLessThan(now().getTime());
  });

  it('T20.14 the address removed appears nowhere in PersonView nor in EnrichmentView: notes of a source, page, bio, summary, value, reason; in capitals or with %40', async () => {
    const [p1] = await profileIds();
    const lena = await person({
      bio: "Write to LENA@ACME.EXAMPLE, not o'lena@acme.example",
      blog: 'https://acme.example/?to=lena%40acme.example',
    });
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: LENA });
    const enrichment = await enrich(lena.id, {
      summary: 'Reachable at Lena@acme.example.',
      facts: { ...makePayload().facts, headline: text('Mail lena@acme.example') },
      scores: { [p1]: { level: 'high', reason: 'Signs lena@acme.example' } },
      dossier: dossier({
        pages_visited: ['https://acme.example/team?c=lena%40acme.example', 'https://acme.example/blog'],
        sources: [
          {
            source_id: 's1',
            url: 'https://acme.example/team?c=lena%40acme.example',
            kind: 'page',
            notes: 'Contact: LENA@acme.example',
          },
          { source_id: 's2', url: 'https://acme.example/blog', kind: 'page', notes: 'Writes about Go.' },
        ],
        emails: [{ email: LENA, source_url: 'https://acme.example/team?c=lena%40acme.example' }],
      }),
    });
    await ok(call('PUT', `/api/people/${lena.id}/notes`, { body: 'Mail lena@acme.example first.' }));
    await ok(call('POST', `/api/people/${lena.id}/emails/remove`, { email: LENA }));
    const fiche = await call('GET', `/api/people/${lena.id}`);
    // The rule of confidentiality (precision 151): o'lena@ is masked too, masking too much is accepted.
    expect(personViewSchema.parse(fiche.body).bio).toBe(`Write to ${REMOVED_EMAIL_MASK}, not o'${REMOVED_EMAIL_MASK}`);
    const enrichmentView = await call('GET', `/api/enrichments/${enrichment.id}`);
    for (const answer of [fiche, enrichmentView]) {
      expect(answer.status).toBe(200);
      expect(answer.text.toLowerCase()).not.toMatch(/lena(@|%40)acme/);
      expect(answer.text).toContain(REMOVED_EMAIL_MASK);
    }
  });
});

// ---------------------------------------------------------------------------
// Dossier, fictitious data
// ---------------------------------------------------------------------------

describe('the dossier of PersonView (fiche 20, #108, T20.15, T20.17)', () => {
  const rich = (): StoredCrawlDossier =>
    dossier({
      sources: [
        { source_id: 's1', url: 'https://acme.example/team', kind: 'page', notes: 'Works at Acme.' },
        {
          source_id: 's2',
          url: 'https://search.example/?q=lena',
          kind: 'search_snippet',
          notes: 'Lena, CTO at Acme.',
          matched_on: ['name', 'employer'],
          image_url: 'https://cdn.example/lena.jpg',
        },
      ],
      emails: [{ email: 'lena@acme.example', source_url: 'https://acme.example/team' }],
      emails_truncated: true,
      public_accounts: [
        { type: 'mastodon', url: 'https://social.example/@lena', source_url: 'https://acme.example/team' },
      ],
    });

  it('T20.15 the dossier of the current enrichment, without its emails; still the current one when a newer « à revoir » exists; null without a current enrichment', async () => {
    const lena = await person();
    expect((await view(lena.id)).dossier).toBeNull();
    await enrich(lena.id, { dossier: rich() });
    await enrich(lena.id, {
      reviewState: 'to_review',
      dossier: dossier({ pages_visited: ['https://other.example/'] }),
    });
    const fiche = await view(lena.id);
    expect(fiche.dossier).toEqual({
      pagesAttempted: ['https://acme.example/team', 'https://acme.example/blog'],
      pagesVisited: ['https://acme.example/team', 'https://acme.example/blog'],
      sources: [
        {
          sourceId: 's1',
          url: 'https://acme.example/team',
          kind: 'page',
          notes: 'Works at Acme.',
          matchedOn: [],
          imageRejected: null,
        },
        {
          sourceId: 's2',
          url: 'https://search.example/?q=lena',
          kind: 'search_snippet',
          notes: 'Lena, CTO at Acme.',
          matchedOn: ['name', 'employer'],
          imageUrl: 'https://cdn.example/lena.jpg',
          imageRejected: null,
        },
      ],
      emailsTruncated: true,
      publicAccounts: [
        { type: 'mastodon', url: 'https://social.example/@lena', sourceUrl: 'https://acme.example/team' },
      ],
    });
    const raw = await call('GET', `/api/people/${lena.id}`);
    expect(Object.keys((raw.body as { dossier: object }).dossier)).not.toContain('emails');
    expect(fiche.enrichments.map((enrichment) => enrichment.reviewState)).toEqual(['to_review', 'ok']);
  });

  it('T20.17 once instance_settings.fixture is set, PersonView holds no imageUrl nor the address of an image of the stored dossier', async () => {
    const image = 'https://cdn.example/lena.jpg';
    const lena = await person();
    await enrich(lena.id, { dossier: rich(), summary: `CTO, photo at ${image}` });
    expect((await call('GET', `/api/people/${lena.id}`)).text).toContain('imageUrl');
    await superuser().query(
      `UPDATE instance_settings SET fixture = '{"scenario":"dev","seed":1,"now":"2026-11-17T09:00:00.000Z","stage":"full","generator_version":25}'`,
    );
    const answer = await call('GET', `/api/people/${lena.id}`);
    expect(answer.status).toBe(200);
    expect(answer.text).not.toContain('imageUrl');
    expect(answer.text).not.toContain('lena.jpg');
    expect(personViewSchema.parse(answer.body).fixture).toBe(true);
  });

  it('T20.17 the same in demo mode (DEMO_MODE=true, without a session)', async () => {
    const demoDb = await createTestDatabase();
    try {
      await runSeed(createDb(demoDb.pool('worker')), {
        scenario: 'demo',
        seed: 1,
        now: new Date('2026-11-18T00:00:00.000Z'),
        people: 200,
        stage: 'full',
        reset: false,
      });
      const image = 'https://cdn.example/demo-avatar.jpg';
      const { rows } = await demoDb
        .pool('superuser')
        .query<{ id: number; current_enrichment_id: string }>(
          `SELECT id, current_enrichment_id::text FROM people WHERE current_enrichment_id IS NOT NULL ORDER BY id LIMIT 1`,
        );
      const target = rows[0];
      expect(target).toBeDefined();
      await demoDb.pool('superuser').query(
        `UPDATE enrichments
         SET payload = jsonb_set(payload, '{summary}', to_jsonb('CTO, photo at ' || $1::text)),
             crawl_dossier = jsonb_set(crawl_dossier, '{sources,0,image_url}', to_jsonb($1::text))
         WHERE id = $2`,
        [image, target?.current_enrichment_id],
      );
      const demoApi = await bootstrapApi({ source: demoApiSource(demoDb), port: 0 });
      try {
        const origin = (await demoApi.getUrl()).replace('[::1]', 'localhost');
        const res = await fetch(`${origin}/api/projects/${DEMO_PROJECT_SLUG}/people/${target?.id}`);
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain('imageUrl');
        expect(text).not.toContain('demo-avatar.jpg');
        expect(personViewSchema.parse(JSON.parse(text)).fixture).toBe(true);
      } finally {
        await demoApi.close();
      }
    } finally {
      await demoDb.drop();
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// History, orgs
// ---------------------------------------------------------------------------

describe('the history and the GitHub profile of the fiche (fiche 20)', () => {
  it('T20.5 the history shows the stars read in stars, without an event starred; profile_changed gives the names of the fields changed, without their values', async () => {
    const lena = await person({ company: 'Acme', bio: 'Old bio' });
    await makeStar(t.writer, {
      projectId: lena.projectId,
      personId: lena.id,
      starredAt: new Date('2026-10-01T00:00:00.000Z'),
    });
    await superuser().query('UPDATE people SET profile_updated_at = $2 WHERE id = $1', [lena.id, now()]);
    await t.writer.transaction((tx) =>
      applyPersonEvent(tx, new RecordingJobSink(), {
        projectId: lena.projectId,
        personId: lena.id,
        event: { type: 'profile_changed', fields: ['company', 'bio'] },
        now: now(),
      }),
    );
    const fiche = await view(lena.id);
    expect(fiche.starredRepos).toEqual([{ name: 'acme/app', starredAt: '2026-10-01T00:00:00.000Z' }]);
    expect(fiche.history.find((entry) => entry.kind === 'star')).toMatchObject({
      at: '2026-10-01T00:00:00.000Z',
      detail: { repo: 'acme/app', removedAt: null },
    });
    expect(fiche.history.map((entry) => entry.kind)).not.toContain('starred');
    expect(fiche.history.find((entry) => entry.kind === 'profile_changed')).toMatchObject({
      detail: { fields: ['company', 'bio'] },
    });
    expect(JSON.stringify(fiche.history)).not.toContain('Old bio');
  });

  it('T20.7 PersonView holds orgs; the list and the export do not; a search on an organisation login found only in orgs does not return the person', async () => {
    const lena = await person({ login: 'lena', orgs: ['zorgcorp'] });
    expect((await view(lena.id)).orgs).toEqual(['zorgcorp']);
    const list = await call('GET', '/api/people');
    expect(list.status).toBe(200);
    expect(list.text).toContain('lena');
    expect(list.text).not.toContain('zorgcorp');
    expect((await call('GET', '/api/export.csv?emails=true')).text).not.toContain('zorgcorp');
    const search = await call('GET', '/api/people?q=zorgcorp');
    expect(search.body).toMatchObject({ total: 0 });
  });

  it('T20.16 a source of the dossier whose image was set aside (imageRejected) has no imageUrl in PersonView, not even when the stored dossier still holds an address', async () => {
    const rejected = 'https://avatars.githubusercontent.com/u/1?v=4';
    const lena = await person();
    await enrich(lena.id, {
      dossier: dossier({
        sources: [
          { source_id: 's1', url: 'https://acme.example/team', kind: 'page', notes: 'Works at Acme.' },
          {
            source_id: 's2',
            url: 'https://acme.example/about',
            kind: 'page',
            notes: 'About.',
            image_url: rejected,
            image_rejected: 'invalid',
          },
        ],
      }),
    });
    const answer = await call('GET', `/api/people/${lena.id}`);
    expect(answer.status, answer.text).toBe(200);
    const fiche = personViewSchema.parse(answer.body);
    expect(fiche.dossier?.sources.map((source) => [source.sourceId, source.imageUrl, source.imageRejected])).toEqual([
      ['s1', undefined, null],
      ['s2', undefined, 'invalid'],
    ]);
    expect(answer.text).not.toContain(rejected);
  });
});

// ---------------------------------------------------------------------------
// Rights, notes, labels, suspect, relaunch
// ---------------------------------------------------------------------------

describe('the rights of the routes of the fiche (fiche 20, model §2.1, T20.6)', () => {
  it('T20.6 a member writes a note and sets a label, but can neither correct, remove an address, relaunch, mark suspect nor delete (forbidden_role, nothing written)', async () => {
    const [p1] = await profileIds();
    const lena = await person({ login: 'lena' });
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: 'lena@acme.example' });
    await enrich(lena.id, { facts: { ...makePayload().facts } });
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    const snapshot = async () => ({
      person: (
        await superuser().query(
          'SELECT overrides, suspect_override, enrich_state, pending_reason FROM people WHERE id = $1',
          [lena.id],
        )
      ).rows,
      events: await events(lena.id),
      emails: (await superuser().query('SELECT * FROM person_emails WHERE person_id = $1', [lena.id])).rows,
      excluded: (await superuser().query('SELECT * FROM excluded_people')).rows,
    });
    const before = await snapshot();
    const path = `/api/people/${lena.id}`;
    const forbidden: Array<[string, string, unknown]> = [
      ['PUT', `${path}/overrides/facts.seniority`, { value: 'lead' }],
      ['PUT', `${path}/overrides/profiles.${p1}`, { level: 'high' }],
      ['PUT', `${path}/overrides/employer`, { value: INITECH }],
      ['PUT', `${path}/overrides/company_facts`, { decision: 'confirm', from_employer_key: 'acme.example' }],
      ['DELETE', `${path}/overrides/employer`, undefined],
      ['POST', `${path}/emails/remove`, { email: 'lena@acme.example' }],
      ['POST', `${path}/relaunch`, undefined],
      ['PUT', `${path}/suspect`, { value: true }],
      ['DELETE', path, { confirmation: 'lena' }],
    ];
    for (const [method, url, body] of forbidden) await refused(call(method, url, body, member), 'forbidden_role');
    expect(await snapshot()).toEqual(before);

    const noted = await call('PUT', `${path}/notes`, { body: 'Met at a conference.' }, member);
    expect(noted.status, noted.text).toBe(200);
    expect(personViewSchema.parse(noted.body).notes).toEqual([
      { id: expect.any(Number), body: 'Met at a conference.', updatedBy: memberId, updatedAt: now().toISOString() },
    ]);
    const labelled = await call('POST', `${path}/labels`, { label: 'champion' }, member);
    expect(labelled.status, labelled.text).toBe(200);
    expect(personViewSchema.parse(labelled.body).labels).toEqual([{ label: 'champion', value: expect.any(String) }]);
    expect((await view(lena.id, member)).emails.map((email) => email.email)).toEqual(['lena@acme.example']);
  });

  it('T20.6 the note: created when none exists, then the row of the smallest id updated; an empty PUT keeps an empty note; every note returned by id', async () => {
    const lena = await person();
    const path = `/api/people/${lena.id}/notes`;
    await ok(call('PUT', path, { body: 'First' }));
    await superuser().query(
      'INSERT INTO person_notes (person_id, body, updated_by, updated_at) VALUES ($1, $2, $3, $4)',
      [lena.id, 'Legacy second note', owner, now()],
    );
    t.api.clock.set(later(1));
    await ok(call('PUT', path, { body: 'Edited' }, member));
    await ok(call('PUT', path, { body: '' }, member));
    const notes = (await view(lena.id)).notes;
    expect(notes.map((note) => [note.body, note.updatedBy])).toEqual([
      ['', memberId],
      ['Legacy second note', owner],
    ]);
    await refused(call('PUT', path, { body: 'x'.repeat(10_001) }));
    await refused(call('PUT', path, { body: 'a\u0000b' }));
    await refused(call('PUT', path, {}));
  });

  it('T20.6 the labels: idempotent, removed by a query label decoded once (/, ?, #, %, +, ., .., Unicode); absent or repeated → 400', async () => {
    const lena = await person();
    const path = `/api/people/${lena.id}/labels`;
    const labels = ['a/b?c#d%e+f', '.', '..', 'équipe ✓'];
    for (const label of labels) {
      await ok(call('POST', path, { label }));
      await ok(call('POST', path, { label: ` ${label} ` }));
    }
    expect((await view(lena.id)).labels.map((item) => item.label).sort()).toEqual([...labels].sort());
    for (const label of labels) await ok(call('DELETE', `${path}?label=${encodeURIComponent(label)}`));
    expect((await view(lena.id)).labels).toEqual([]);
    await refused(call('DELETE', path));
    await refused(call('DELETE', `${path}?label=a&label=b`));
    await refused(call('POST', path, { label: '' }));
  });

  it('T20.6 a label that holds an address removed: shown masked, with the identifier of its row as value; DELETE by that value removes it', async () => {
    const lena = await person();
    const path = `/api/people/${lena.id}/labels`;
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: 'lena@acme.example' });
    await ok(call('POST', path, { label: 'ask lena@acme.example' }));
    await ok(call('POST', `/api/people/${lena.id}/emails/remove`, { email: 'lena@acme.example' }));
    const { rows } = await superuser().query<{ id: string }>(
      `SELECT id FROM labels WHERE label = 'ask lena@acme.example'`,
    );
    const fiche = await view(lena.id);
    expect(fiche.labels).toEqual([{ label: `ask ${REMOVED_EMAIL_MASK}`, value: rows[0]?.id }]);
    const answer = await call('DELETE', `${path}?labelId=${encodeURIComponent(rows[0]?.id ?? '')}`);
    expect(answer.status, answer.text).toBe(200);
    expect(personViewSchema.parse(answer.body).labels).toEqual([]);
  });

  it('T20.6 DELETE names a label by its text (label) or by the identifier of its row (labelId), never both: a text equal to the identifier of another label removes only itself', async () => {
    const lena = await person();
    const path = `/api/people/${lena.id}/labels`;
    await ok(call('POST', path, { label: 'beta' }));
    const { rows } = await superuser().query<{ id: string }>(`SELECT id FROM labels WHERE label = 'beta'`);
    const betaId = rows[0]?.id ?? '';
    await ok(call('POST', path, { label: betaId }));
    const texts = async () => (await view(lena.id)).labels.map((item) => item.label).sort();
    expect(await texts()).toEqual([betaId, 'beta'].sort());
    await ok(call('DELETE', `${path}?label=${encodeURIComponent(betaId)}`));
    expect(await texts()).toEqual(['beta']);
    await refused(call('DELETE', `${path}?label=beta&labelId=${encodeURIComponent(betaId)}`));
    await refused(call('DELETE', `${path}?labelId=not-an-id`));
    await ok(call('DELETE', `${path}?labelId=${encodeURIComponent(betaId)}`));
    expect(await texts()).toEqual([]);
  });

  it('suspect (E16) and relaunch (E14) by the owner, each with its event, and processed flag on PersonView (fiche 20)', async () => {
    const lena = await person();
    expect((await view(lena.id)).processed).toBe(false);
    await enrich(lena.id);
    expect((await view(lena.id)).processed).toBe(true);
    const suspect = await call('PUT', `/api/people/${lena.id}/suspect`, { value: true });
    expect(suspect.status, suspect.text).toBe(200);
    expect(personViewSchema.parse(suspect.body)).toMatchObject({
      suspect: true,
      suspectOverride: true,
      processed: true,
    });
    await ok(call('PUT', `/api/people/${lena.id}/suspect`, { value: null }));
    const relaunched = await call('POST', `/api/people/${lena.id}/relaunch`);
    expect(relaunched.status, relaunched.text).toBe(200);
    // Relaunching a previously enriched person keeps processed = true (enrichment_counted stays true).
    expect(personViewSchema.parse(relaunched.body)).toMatchObject({ enrichState: 'pending', processed: true });
    expect((await events(lena.id)).filter((event) => event.kind !== 'enriched')).toEqual([
      { kind: 'suspect_marked', actor: owner, detail: { suspect_override: true } },
      { kind: 'suspect_marked', actor: owner, detail: { suspect_override: null } },
      { kind: 'relaunched', actor: owner, detail: {} },
    ]);
    await refused(call('PUT', `/api/people/${lena.id}/suspect`, { value: 'yes' }));
  });
});

// ---------------------------------------------------------------------------
// Exclusion (E20)
// ---------------------------------------------------------------------------

describe('Supprimer et ne plus traiter (fiche 20, E20, T20.3)', () => {
  it('T20.3 the deletion leaves no row in the tables of the person (v16 tables included), sends companies.recompute, and the sync never creates it again', async () => {
    const [p1] = await profileIds();
    const lena = await person({ login: 'lena', githubId: 777_001 });
    await makeStar(t.writer, { projectId: lena.projectId, personId: lena.id, starredAt: now() });
    await makeStarredRead(t.writer, { personId: lena.id, state: 'complete' });
    const listed = await makeGithubRepo(t.writer);
    await makeAudienceStar(t.writer, { personId: lena.id, repoId: listed.id });
    await enrich(lena.id, { scores: { [p1]: 'high' } });
    await makeLockDossier(t.writer, { personId: lena.id }, { now: now() });
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: 'lena@acme.example' });
    await ok(call('PUT', `/api/people/${lena.id}/notes`, { body: 'A note' }));
    await ok(call('POST', `/api/people/${lena.id}/labels`, { label: 'champion' }));
    await refused(call('DELETE', `/api/people/${lena.id}`, { confirmation: 'Lena' }));
    await clearRecompute();
    const answer = await call('DELETE', `/api/people/${lena.id}`, { confirmation: 'lena' });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toEqual({ deleted: true });
    expect(await recomputeJobs(superuser())).toBe(1);
    for (const table of [
      'stars',
      'audience_stars',
      'starred_reads',
      'enrichments',
      'locks',
      'lock_dossiers',
      'person_facts',
      'person_fact_values',
      'person_profile_scores',
      'person_emails',
      'person_notes',
      'person_labels',
      'person_events',
    ]) {
      const { rows } = await superuser().query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE person_id = $1`,
        [lena.id],
      );
      expect(rows[0]?.n, table).toBe(0);
    }
    const { rows: excluded } = await superuser().query('SELECT github_id::int, excluded_by FROM excluded_people');
    expect(excluded).toEqual([{ github_id: 777_001, excluded_by: owner }]);
    await refused(call('GET', `/api/people/${lena.id}`), 'not_found');

    // The sync of the repository meets the stargazer again: never created again.
    const run = await t.writer.transaction((tx) => openRun(tx, { kind: 'own_repo', projectId: lena.projectId }, now()));
    const stargazer: Stargazer = {
      githubId: 777_001,
      login: 'lena',
      name: null,
      bio: null,
      company: null,
      blog: null,
      location: null,
      twitter: null,
      email: null,
      followers: 1,
      publicRepos: 1,
      githubCreatedAt: new Date('2020-01-01T00:00:00.000Z'),
      starredAt: now(),
    };
    const result = await t.writer.transaction((tx) =>
      writeOwnRepoLot(
        tx,
        new RecordingJobSink(),
        { runId: run.id, projectId: lena.projectId, stargazers: [stargazer], pages: 1, cost: 1 },
        now(),
      ),
    );
    expect(result).toMatchObject({ status: 'written', created: 0, excluded: 1 });
    const { rows: again } = await superuser().query('SELECT id FROM people WHERE github_id = 777001');
    expect(again).toEqual([]);
  });

  it('T20.3 the confirmation is required (validation, nothing deleted); an unknown person → not_found', async () => {
    const lena = await person({ login: 'lena' });
    await refused(call('DELETE', `/api/people/${lena.id}`, {}));
    await refused(call('DELETE', `/api/people/${lena.id}`, { confirmation: 'other' }));
    expect((await view(lena.id)).login).toBe('lena');
    await refused(call('DELETE', '/api/people/999999', { confirmation: 'lena' }), 'not_found');
  });
});

// ---------------------------------------------------------------------------
// Concurrency (revue de l'étape 9): dates and configuration read under the locks
// ---------------------------------------------------------------------------

describe('the corrections under the locks (fiche 20, model §2.3, revue de l’étape 9)', () => {
  /** Waits until a statement waits for a lock, or until the request is answered. */
  async function blockedOr(answered: () => boolean): Promise<void> {
    await eventually(
      async () => {
        if (answered()) return true;
        const { rows } = await superuser().query<{ n: number }>(
          'SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted',
        );
        return (rows[0]?.n ?? 0) > 0;
      },
      15_000,
      20,
    );
  }

  async function holding(
    statements: (client: { query: (text: string, values?: unknown[]) => Promise<unknown> }) => Promise<unknown>,
  ) {
    const client = await superuser().connect();
    await client.query('BEGIN');
    await statements(client);
    return {
      release: async () => {
        await client.query('COMMIT');
        client.release();
      },
    };
  }

  it('T20.12 a decision and a correction are dated when the row lock of the person is taken, not before (two connections)', async () => {
    const lena = await person();
    await enrich(lena.id, { facts: { ...makePayload().facts, company_size: choice('51-200') } });
    await ok(put(lena.id, 'employer', { value: GLOBEX }));
    for (const [field, body] of [
      ['company_facts', { decision: 'clear', from_employer_key: 'acme.example' }],
      ['facts.seniority', { value: 'lead' }],
    ] as const) {
      const holder = await holding((client) =>
        client.query('SELECT id FROM people WHERE id = $1 FOR UPDATE', [lena.id]),
      );
      let done = false;
      const answer = put(lena.id, field, body).finally(() => {
        done = true;
      });
      await blockedOr(() => done);
      const locked = later(2);
      t.api.clock.set(locked);
      await holder.release();
      expect((await answer).status).toBe(200);
      const stored = (await overridesOf(lena.id))[field];
      const at = Array.isArray(stored) ? (stored.at(-1) as { at: string }).at : (stored as { at: string }).at;
      expect(at, field).toBe(locked.toISOString());
    }
  });

  it('T20.12 save_enrichment dates the enrichment when the row lock of the person is taken, not before (two connections)', async () => {
    const lena = await person();
    const agent = await t.agent(await t.token('agent'));
    const instructions = await agent.instructions();
    const [lock] = await agent.next(1, instructions);
    if (lock === undefined) throw new Error('no lock served');
    const fetched = await agent.person(lock);
    await agent.saveDossier(lock, minimalDossier(fetched));
    const read = await agent.dossier(lock);
    const holder = await holding((client) => client.query('SELECT id FROM people WHERE id = $1 FOR UPDATE', [lena.id]));
    let done = false;
    const saved = agent.save(lock, instructions, minimalPayload(read)).finally(() => {
      done = true;
    });
    await blockedOr(() => done);
    // Ten minutes later: within the 30 minutes of the lock.
    const locked = new Date(now().getTime() + 10 * 60 * 1000);
    t.api.clock.set(locked);
    await holder.release();
    const answer = await saved;
    expect(answer.isError, answer.text).toBe(false);
    const { rows } = await superuser().query<{ created_at: Date }>(
      'SELECT created_at FROM enrichments WHERE person_id = $1',
      [lena.id],
    );
    expect(rows.map((row) => row.created_at.toISOString())).toEqual([locked.toISOString()]);
  });

  it('T20.11 a correction reads the profiles under the lock of projects: a profile archived by a write that commits meanwhile is refused (validation)', async () => {
    const [, p2] = await profileIds();
    const lena = await person();
    const holder = await holding(async (client) => {
      await client.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [lena.projectId]);
      await client.query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [p2, now()]);
    });
    let done = false;
    const answer = put(lena.id, `profiles.${p2}`, { level: 'high' }).finally(() => {
      done = true;
    });
    await blockedOr(() => done);
    await holder.release();
    await refused(answer);
    expect(await overridesOf(lena.id)).toEqual({});
  });

  it('T20.9 a correction reads the published configuration under the lock of projects: a fact removed by a publication that commits meanwhile is refused (validation)', async () => {
    const lena = await person();
    const v1 = fullConfig();
    await publishNext({ ...v1, facts: v1.facts.filter((fact) => fact.key !== 'headline') });
    const { rows } = await superuser().query<{ version: number }>(
      'SELECT max(version)::int AS version FROM config_versions',
    );
    // The version 2 published, then set back to the version 1 under the lock: the « publication » of the v2 commits during the correction.
    await superuser().query('UPDATE projects SET config_version = 1 WHERE id = $1', [lena.projectId]);
    const holder = await holding(async (client) => {
      await client.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [lena.projectId]);
      await client.query('UPDATE projects SET config_version = $1 WHERE id = $2', [rows[0]?.version, lena.projectId]);
    });
    let done = false;
    const answer = put(lena.id, 'facts.headline', { value: 'Builder' }).finally(() => {
      done = true;
    });
    await blockedOr(() => done);
    await holder.release();
    await refused(answer);
    expect(await overridesOf(lena.id)).toEqual({});
  });
});

describe('T20.19 PersonView after E22 purge (enrichment_trimmed)', () => {
  it('T20.19 resets enrichment state/facts/profiles/dossier/crawl emails while preserving notes, labels, GitHub & E21 emails, and marks deleted-enrichment history events with enrichmentId: null', async () => {
    const [p1] = await profileIds();
    const lena = await person({ login: 'lena_trimmed' });
    const e1 = await enrich(lena.id, {
      scores: { [p1]: 'high' },
      dossier: dossier({
        emails: [
          { email: 'crawl@acme.example', source_url: 'https://acme.example/team' },
          { email: 'removed@acme.example', source_url: 'https://acme.example/team' },
        ],
      }),
    });
    // Also create a to_review enrichment and validate it (writes `validated` event referencing e2).
    const e2 = await enrich(lena.id, { reviewState: 'to_review', scores: { [p1]: 'medium' }, at: later(1) });
    await t.writer.transaction((tx) =>
      applyPersonEvent(tx, new RecordingJobSink(), {
        projectId: lena.projectId,
        personId: lena.id,
        event: { type: 'review_validated', enrichmentId: e2.id, actor: owner },
        now: later(2),
      }),
    );
    // Add GitHub email, remove one email (E21), add note + label.
    await makePersonEmail(t.writer, {
      personId: lena.id,
      projectId: lena.projectId,
      emailNorm: 'gh@acme.example',
      fromGithub: true,
    });
    await ok(call('POST', `/api/people/${lena.id}/emails/remove`, { email: 'removed@acme.example' }));
    await ok(call('PUT', `/api/people/${lena.id}/notes`, { body: 'Preserved note' }));
    await ok(call('POST', `/api/people/${lena.id}/labels`, { label: 'keep-me' }));

    // Before purge: enriched & validated history items carry non-null enrichmentId.
    const before = await view(lena.id);
    const beforeRefs = before.history.filter(
      (item): item is Extract<PersonView['history'][number], { kind: 'enriched' | 'validated' | 'hidden' }> =>
        item.kind === 'enriched' || item.kind === 'validated' || item.kind === 'hidden',
    );
    expect(beforeRefs.length).toBeGreaterThanOrEqual(3);
    expect(beforeRefs.every((item) => item.enrichmentId !== null)).toBe(true);
    expect(beforeRefs.some((item) => item.enrichmentId === e1.id)).toBe(true);
    expect(beforeRefs.some((item) => item.enrichmentId === e2.id)).toBe(true);

    // Apply E22 purge (with keep = 0 so this single person is trimmed).
    const res = await t.writer.transaction((tx) =>
      trimExcessSlice(tx, new RecordingJobSink(), {
        projectId: lena.projectId,
        candidateIds: [lena.id],
        actor: owner,
        keep: 0,
        now: later(3),
        recheckFree: () => ({ ok: true }),
      }),
    );
    expect(res).toEqual({ outcome: 'trimmed', trimmed: 1 });

    // After purge: PersonView parses cleanly with no error even though enrichments rows are gone!
    const after = await view(lena.id);
    expect(after.enrichState).toBe('pending');
    expect(after.currentEnrichmentId).toBeNull();
    expect(after.employer).toBe('unknown');
    expect(after.dossier).toBeNull();
    expect(after.enrichments).toEqual([]);
    expect(after.facts.every((f) => f.state === 'not_searched')).toBe(true);
    expect(after.profiles.every((p) => p.level === null)).toBe(true);
    expect(after.emails.map((e) => e.email)).toEqual(['gh@acme.example']);
    expect(after.notes.map((n) => n.body)).toEqual(['Preserved note']);
    expect(after.labels.map((l) => l.label)).toEqual(['keep-me']);

    // History keeps `enrichment_trimmed` event AND all prior enriched/validated events with `enrichmentId: null`.
    const trimmedEvent = after.history.find((item) => item.kind === 'enrichment_trimmed');
    expect(trimmedEvent).toMatchObject({ kind: 'enrichment_trimmed', actor: owner, detail: {} });
    const afterRefs = after.history.filter(
      (item): item is Extract<PersonView['history'][number], { kind: 'enriched' | 'validated' | 'hidden' }> =>
        item.kind === 'enriched' || item.kind === 'validated' || item.kind === 'hidden',
    );
    expect(afterRefs).toHaveLength(beforeRefs.length);
    expect(afterRefs.every((item) => item.enrichmentId === null)).toBe(true);
  });
});
