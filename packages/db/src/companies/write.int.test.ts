import {
  type Config,
  type StoredFactValue,
  type StoredPayload,
  storedCompanyFactsSchema,
  storedProfileScoresSchema,
} from '@gitaudience/shared';
import {
  excludePerson,
  makeConfigVersion,
  makeEnrichment,
  makeMember,
  makePayload,
  makePerson,
  makeProject,
  makeTargetProfile,
  makeTargetProfileVersion,
  type PersonRow,
  setOverride,
  skipPerson,
} from '@test/factories/index.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { sampleCustomersConfig } from '@test/support/sample-config.js';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Executor } from '../client.js';
import { applyPersonEvent, type PersonEventInput } from '../lifecycle/write.js';
import { readCompanyRecomputation, readCompanyRows } from './read.js';
import { recomputeCompanies } from './write.js';

/**
 * `companies.recompute` on the database (fiche 17, model §4.6, v16): the
 * set-based recomputation (`recomputeCompanies`), the votes of the
 * `company` facts (#106), their eligibility, the scores by target profile
 * (#107), and the events that send it (model §4.3). The handler, its
 * replay and the pass after the last write are tested in
 * apps/api/src/companies/companies.jobs.int.test.ts; the routes in
 * companies.int.test.ts.
 */

const NOW = new Date('2026-11-17T15:00:00.000Z');
const HOUR = 3_600_000;
const at = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
const iso = (date: Date) => date.toISOString();

/** The starting configuration, with a `company` fact of each type it lacks: `bool`, `text` and `multi` (#106). */
function testConfig(): Config {
  const config = sampleCustomersConfig();
  return {
    ...config,
    facts: [
      ...config.facts,
      { key: 'self_hosted', label: 'Self-hosted', description: 'Runs its own tools.', type: 'bool', scope: 'company' },
      { key: 'main_product', label: 'Main product', description: 'Its product.', type: 'text', scope: 'company' },
      {
        key: 'stack',
        label: 'Stack',
        description: 'Languages of its engineering team.',
        type: 'multi',
        scope: 'company',
        options: ['go', 'rust', 'python', 'ruby', 'java', 'php', 'elixir'].map((key) => ({
          key,
          label: key.toUpperCase(),
        })),
      },
    ],
  };
}

let db: TestDatabase;
let superuser: Pool;
let exec: Executor;
let projectId: number;
let owner: number;
/** Two active target profiles, version 1. */
let p1: number;
let p2: number;

beforeAll(async () => {
  db = await createTestDatabase();
  superuser = db.pool('superuser');
  exec = createDb(db.pool('worker'));
  projectId = (await makeProject(exec)).id;
  owner = (await makeMember(exec)).id;
  await makeConfigVersion(exec, { projectId, version: 1, config: testConfig() });
  await superuser.query('UPDATE projects SET config_version = 1 WHERE id = $1', [projectId]);
  p1 = (await makeTargetProfile(exec, { projectId, name: 'Buyers', displayOrder: 1 })).profile.id;
  p2 = (await makeTargetProfile(exec, { projectId, name: 'Builders', displayOrder: 2 })).profile.id;
});
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await superuser.query('TRUNCATE people, companies RESTART IDENTITY CASCADE');
  // Only the two profiles of beforeAll stay, active.
  await superuser.query('UPDATE target_profiles SET archived_at = NULL');
  await superuser.query('DELETE FROM target_profiles WHERE id > $1', [p2]);
});

type Employer = StoredPayload['employer'];
const acme: Employer = { name: 'Acme', domain: 'acme.example', source: 's1' };
const globex: Employer = { name: 'Globex', domain: 'globex.example', source: 's1' };
const initech: Employer = { name: 'Initech', domain: 'initech.example', source: 's1' };

const choice = (value: string): StoredFactValue => ({ value, source: 's1' });
const bool = (value: boolean): StoredFactValue => ({ value, source: 's1' });
const text = (value: string): StoredFactValue => ({ value, source: 's1' });
const multi = (...keys: string[]): StoredFactValue => ({ values: keys.map((key) => ({ key, source: 's1' })) });
const list = (...values: string[]): StoredFactValue => ({ values: values.map((value) => ({ value, source: 's1' })) });
const unknown: StoredFactValue = { value: 'unknown' };

interface Enriched {
  employer?: Employer;
  facts?: Record<string, StoredFactValue>;
  scores?: Partial<Record<'p1' | 'p2', 'high' | 'medium' | 'low' | 'unknown'>>;
  /** The date of the enrichment: `person_facts.enriched_at` (the observation). */
  at?: Date;
  reviewState?: 'ok' | 'to_review';
  person?: Parameters<typeof makePerson>[1];
  jobs?: RecordingJobSink;
}

/** The payload of an enrichment: the employer, these facts only, the scores of the two profiles at version 1. */
function payloadOf(values: Enriched) {
  const scores: StoredPayload['profile_scores'] = {};
  const profileVersions: Record<string, number> = {};
  for (const [name, level] of Object.entries(values.scores ?? {})) {
    const id = String(name === 'p1' ? p1 : p2);
    scores[id] = { level };
    profileVersions[id] = 1;
  }
  return {
    payload: makePayload({ employer: values.employer ?? acme, facts: values.facts ?? {}, profile_scores: scores }),
    profileVersions,
  };
}

/** A new person of the audience with an accepted enrichment (`done` unless `to_review`). */
async function enriched(values: Enriched = {}): Promise<PersonRow> {
  const person = await makePerson(exec, values.person ?? {});
  await enrich(person.id, values);
  return person;
}

/** A new enrichment of a person (E6, or E7 when `to_review`). */
async function enrich(personId: number, values: Enriched = {}) {
  return makeEnrichment(
    exec,
    { personId, reviewState: values.reviewState ?? 'ok', configVersion: 1, ...payloadOf(values) },
    { now: values.at ?? at(10), jobs: values.jobs ?? new RecordingJobSink() },
  );
}

async function recompute(now = NOW) {
  return exec.transaction((tx) => recomputeCompanies(tx, projectId, now));
}

async function rows() {
  return readCompanyRows(exec, projectId);
}

/** A company as stored, with its JSON parsed by the schemas of packages/shared. */
async function company(key: string) {
  const row = (await rows()).find((candidate) => candidate.key === key);
  if (row === undefined) return undefined;
  return {
    ...row,
    facts: storedCompanyFactsSchema.parse(row.facts),
    profileScores: storedProfileScoresSchema.parse(row.profileScores),
  };
}

async function idsByKey(): Promise<Record<string, number>> {
  const { rows: found } = await superuser.query<{ key: string; id: string }>('SELECT key, id FROM companies');
  return Object.fromEntries(found.map((row) => [row.key, Number(row.id)]));
}

async function apply(personId: number, event: PersonEventInput, jobs = new RecordingJobSink(), now = NOW) {
  await exec.transaction((tx) => applyPersonEvent(tx, jobs, { projectId, personId, event, now }));
  return jobs.names();
}

const employerOverride = (name: string, domain: string | null) => ({ value: { name, domain } });

function decision(
  kind: 'confirm' | 'clear',
  from: { name: string; domain: string },
  to: { name: string; domain: string } | null,
  when: Date,
) {
  return {
    decision: kind,
    from_employer_key: from.domain,
    from_employers: [from],
    to_employer_key: to?.domain ?? null,
    to_employer: to,
    by: owner,
    at: iso(when),
  };
}

describe('the recomputation of companies (fiche 17, model §4.6)', () => {
  it('T17.2 two people with the same domain make one company; its name, person_count and enriched_count', async () => {
    await enriched({ employer: { ...acme, name: 'ACME Inc' } });
    await enriched({ employer: acme, at: at(5) });
    await enriched({ employer: acme, at: at(4) });
    // A person of the audience still pending carries the key too (an employer correction without enrichment).
    const waiting = await makePerson(exec);
    await setOverride(exec, {
      personId: waiting.id,
      field: 'employer',
      entry: employerOverride('Acme', 'acme.example'),
      actor: owner,
    });
    expect(await recompute()).toEqual({ companies: 1, deleted: 0 });
    expect(await rows()).toEqual([
      {
        key: 'acme.example',
        domain: 'acme.example',
        nameKey: null,
        // The most frequent name, done or not (3 Acme against 1 ACME Inc).
        name: 'Acme',
        facts: {},
        profileScores: {},
        personCount: 4,
        enrichedCount: 3,
      },
    ]);
  });

  it('T17.2 a company without a usable domain is keyed by its name (name:), its domain null', async () => {
    await enriched({ employer: { name: 'Hooli GmbH', domain: null, source: 's1' } });
    await enriched({ employer: { name: 'hooli', domain: 'gmail.com', source: 's1' } });
    await recompute();
    expect(await rows()).toEqual([
      expect.objectContaining({ key: 'name:hooli', domain: null, nameKey: 'hooli', personCount: 2, enrichedCount: 2 }),
    ]);
  });

  it('T17.3 equal frequencies: the value of the most recent observation (person_facts.enriched_at), for the name too', async () => {
    await enriched({ employer: { ...acme, name: 'Acme Older' }, facts: { industry: choice('saas') }, at: at(9) });
    await enriched({ employer: { ...acme, name: 'Acme Newer' }, facts: { industry: choice('fintech') }, at: at(2) });
    await recompute();
    const found = await company('acme.example');
    expect(found?.name).toBe('Acme Newer');
    expect(found?.facts.industry).toEqual({ type: 'choice', value: 'fintech', voters: 2, known: 2 });
  });

  it('T17.3 a person without a current enrichment comes after the others for the name', async () => {
    const waiting = await makePerson(exec);
    await setOverride(exec, {
      personId: waiting.id,
      field: 'employer',
      entry: employerOverride('Aardvark', 'acme.example'),
      actor: owner,
    });
    await enriched({ employer: { ...acme, name: 'Acme' }, at: at(9) });
    await recompute();
    expect((await company('acme.example'))?.name).toBe('Acme');
  });

  it('T17.4 a change of employer: the earlier company, left empty, disappears; the new one appears', async () => {
    const person = await enriched({ employer: acme, at: at(9) });
    await recompute();
    expect((await rows()).map((row) => row.key)).toEqual(['acme.example']);
    // A new current enrichment at Globex (E14, then E6).
    await apply(person.id, { type: 'relaunched', actor: owner });
    await enrich(person.id, { employer: globex, at: at(1) });
    expect(await recompute()).toEqual({ companies: 1, deleted: 1 });
    expect((await rows()).map((row) => row.key)).toEqual(['globex.example']);
  });

  it('T17.4 a person out of the audience (gone, suspect) leaves the company; the company stays while one person has the key', async () => {
    const leaving = await enriched({ employer: acme });
    await enriched({ employer: acme });
    await recompute();
    await superuser.query('UPDATE people SET gone_at = $2 WHERE id = $1', [leaving.id, iso(NOW)]);
    await apply(leaving.id, { type: 'gone' });
    await recompute();
    expect(await company('acme.example')).toMatchObject({ personCount: 1, enrichedCount: 1 });
  });

  it('T17.6 run twice, or two at once, on an empty table and then on companies: the same table, key and id stable', async () => {
    expect(await recompute()).toEqual({ companies: 0, deleted: 0 });
    await Promise.all([recompute(), recompute()]);
    expect(await rows()).toEqual([]);

    await enriched({ employer: acme, facts: { industry: choice('saas') }, scores: { p1: 'high' } });
    await enriched({ employer: globex });
    await recompute();
    const first = await rows();
    const ids = await idsByKey();
    await recompute(new Date(NOW.getTime() + HOUR));
    await Promise.all([recompute(new Date(NOW.getTime() + 2 * HOUR)), recompute(new Date(NOW.getTime() + 2 * HOUR))]);
    expect(await rows()).toEqual(first);
    expect(await idsByKey()).toEqual(ids);
    expect(await readCompanyRecomputation(exec, projectId)).toEqual(first);
    const { rows: dates } = await superuser.query<{ computed_at: Date }>('SELECT DISTINCT computed_at FROM companies');
    expect(dates.map((row) => iso(row.computed_at))).toEqual([iso(new Date(NOW.getTime() + 2 * HOUR))]);
  });
});

describe('the facts of a company (T17.10, #106)', () => {
  it('T17.10 choice, bool and text: the most frequent value among the people in done, stored as a key, true / false, the display', async () => {
    const facts = (industry: string, hosted: boolean, product: string) => ({
      industry: choice(industry),
      self_hosted: bool(hosted),
      main_product: text(product),
    });
    await enriched({ facts: facts('saas', true, 'rocket launcher'), at: at(9) });
    await enriched({ facts: facts('saas', true, 'Rocket  Launcher'), at: at(8) });
    await enriched({ facts: facts('fintech', false, 'Other'), at: at(1) });
    await recompute();
    const found = await company('acme.example');
    expect(found?.facts).toEqual({
      // The option key, never the label.
      industry: { type: 'choice', value: 'saas', voters: 3, known: 3 },
      // The string 'true', never a JSON boolean.
      self_hosted: { type: 'bool', value: 'true', voters: 3, known: 3 },
      // Compared by valueNorm, shown in the form of the most recent observation.
      // With its valueNorm, matched by the filter fact.<key> (review of step 6).
      main_product: { type: 'text', value: 'Rocket Launcher', norm: 'rocket launcher', voters: 3, known: 3 },
    });
  });

  it('T17.10 multi and list: the 5 most frequent with their count, a sixth left out; keys for multi, displays for list', async () => {
    await enriched({ facts: { stack: multi('go', 'rust', 'python', 'ruby', 'java', 'php') }, at: at(9) });
    await enriched({
      facts: { stack: multi('go', 'rust', 'python'), competitor_tool: list('Flowpine', 'Zapline') },
      at: at(8),
    });
    await enriched({ facts: { stack: multi('go', 'elixir'), competitor_tool: list('flowpine') }, at: at(7) });
    await recompute();
    const found = await company('acme.example');
    expect(found?.facts.stack).toEqual({
      type: 'multi',
      values: [
        { value: 'go', count: 3 },
        // Same count, same most recent observation (8 h): its position decides (rust 1, python 2).
        { value: 'rust', count: 2 },
        { value: 'python', count: 2 },
        // elixir (at 7 h) is more recent than java, php and ruby (at 9 h).
        { value: 'elixir', count: 1 },
        // ruby, java and php: same count, same observation; the position in the multi of that observation: ruby (3).
        { value: 'ruby', count: 1 },
      ],
      voters: 3,
      known: 3,
    });
    expect(found?.facts.competitor_tool).toEqual({
      type: 'list',
      values: [
        // Compared by valueNorm, shown in the form of the most recent observation.
        { value: 'flowpine', norm: 'flowpine', count: 2 },
        { value: 'Zapline', norm: 'zapline', count: 1 },
      ],
      voters: 3,
      known: 2,
    });
  });

  it('T17.10 ties of list: count, then most recent observation, then position, then binary order of value_norm', async () => {
    // At the same date and the same positions, in two people: the binary order of value_norm decides.
    await enriched({ facts: { competitor_tool: list('b', 'x') }, at: at(5) });
    await enriched({ facts: { competitor_tool: list('a', 'y') }, at: at(5) });
    await recompute();
    const values = (await company('acme.example'))?.facts.competitor_tool;
    expect(values).toMatchObject({ values: [{ value: 'a' }, { value: 'b' }, { value: 'x' }, { value: 'y' }] });
  });

  it('T17.10 (point 91) position and form shown come from the most recent observation; at the same date, the position, then the form in binary order', async () => {
    // Same date: the position decides before the form ('Flow pine' would come first in binary order).
    await enriched({ facts: { competitor_tool: list('flow PINE', 'x') }, at: at(5) });
    await enriched({ facts: { competitor_tool: list('y', 'Flow pine') }, at: at(5) });
    // Same date, same position: the form in binary order.
    await enriched({ facts: { competitor_tool: list('gamma') }, at: at(3) });
    await enriched({ facts: { competitor_tool: list('Gamma') }, at: at(3) });
    await recompute();
    expect((await company('acme.example'))?.facts.competitor_tool).toMatchObject({
      values: [
        // Two each: the most recent observation first.
        { value: 'Gamma', count: 2 },
        { value: 'flow PINE', count: 2 },
        // One each, same date: the position of their observation (y at 0, x at 1), not the binary order.
        { value: 'y', count: 1 },
        { value: 'x', count: 1 },
      ],
    });
  });

  it('T17.10 unknown does not vote; voters and known; a fact without a known value is absent; to_review and pending do not vote', async () => {
    await enriched({ facts: { industry: choice('saas'), self_hosted: unknown, main_product: unknown } });
    await enriched({ facts: { industry: unknown, self_hosted: unknown } });
    // A person to_review (E7) and a person pending (E14 after done) carry the key but do not vote.
    await enriched({ facts: { industry: choice('fintech') }, reviewState: 'to_review' });
    const relaunched = await enriched({ facts: { industry: choice('fintech'), self_hosted: bool(false) } });
    await apply(relaunched.id, { type: 'relaunched', actor: owner });
    await recompute();
    const found = await company('acme.example');
    expect(found).toMatchObject({ personCount: 3, enrichedCount: 2 });
    expect(found?.facts).toEqual({ industry: { type: 'choice', value: 'saas', voters: 2, known: 1 } });
  });

  it('T17.10 a key absent from the published configuration is voted all the same (the recompute reads no configuration)', async () => {
    const removed: Config = { ...testConfig(), facts: testConfig().facts.filter((fact) => fact.key !== 'self_hosted') };
    await makeConfigVersion(exec, { projectId, version: 2, config: removed });
    await superuser.query('UPDATE projects SET config_version = 2 WHERE id = $1', [projectId]);
    try {
      // The enrichment of version 1 still holds the fact.
      await enriched({ facts: { self_hosted: bool(false) } });
      await recompute();
      expect((await company('acme.example'))?.facts.self_hosted).toEqual({
        type: 'bool',
        value: 'false',
        voters: 1,
        known: 1,
      });
    } finally {
      await superuser.query('UPDATE projects SET config_version = 1 WHERE id = $1', [projectId]);
      await superuser.query('DELETE FROM config_versions WHERE project_id = $1 AND version = 2', [projectId]);
    }
  });

  it('T17.10 a correction of a company fact sends the recompute (E15) and votes; one that changes no projection, or of a person fact, does not', async () => {
    const person = await enriched({ facts: { industry: choice('saas') } });
    const jobs = new RecordingJobSink();
    const entry = {
      value: 'fintech',
      employer_key: 'acme.example',
      employer: { name: 'Acme', domain: 'acme.example' },
    };
    await setOverride(
      exec,
      { personId: person.id, field: 'facts.industry', entry, actor: owner },
      { jobs, now: at(1) },
    );
    expect(jobs.names()).toEqual(['companies.recompute']);
    await recompute();
    expect((await company('acme.example'))?.facts.industry).toMatchObject({ value: 'fintech' });
    // The same correction set again: the projections do not change, nothing is sent.
    jobs.clear();
    await setOverride(exec, { personId: person.id, field: 'facts.industry', entry, actor: owner }, { jobs, now: NOW });
    expect(jobs.names()).toEqual([]);
    // A correction of a person fact: no company reads it.
    await setOverride(
      exec,
      { personId: person.id, field: 'facts.seniority', entry: { value: 'lead' }, actor: owner },
      { jobs },
    );
    expect(jobs.names()).toEqual([]);
  });
});

describe('the eligibility of a company value (T17.12, #106)', () => {
  it('T17.12 a correction of the employer without decision: the values of the earlier employer vote for neither company', async () => {
    const moved = await enriched({ facts: { industry: choice('saas') }, at: at(9) });
    await enriched({ employer: globex, facts: { industry: choice('fintech') }, at: at(9) });
    await setOverride(
      exec,
      { personId: moved.id, field: 'employer', entry: employerOverride('Globex', 'globex.example'), actor: owner },
      { now: at(5) },
    );
    const { rows: pending } = await superuser.query(
      'SELECT employer_key, company_facts_pending FROM person_facts WHERE person_id = $1',
      [moved.id],
    );
    expect(pending).toEqual([{ employer_key: 'globex.example', company_facts_pending: true }]);
    await recompute();
    expect(await company('acme.example')).toBeUndefined();
    expect((await company('globex.example'))?.facts.industry).toEqual({
      type: 'choice',
      value: 'fintech',
      voters: 2,
      known: 1,
    });
  });

  it('T17.12 a value with a null employer_key never votes', async () => {
    // An enrichment without employer: its company values carry no key.
    const person = await enriched({ employer: 'unknown', facts: { industry: choice('saas') }, at: at(9) });
    await setOverride(
      exec,
      { personId: person.id, field: 'employer', entry: employerOverride('Acme', 'acme.example'), actor: owner },
      { now: at(5) },
    );
    const { rows: values } = await superuser.query(
      "SELECT employer_key FROM person_fact_values WHERE person_id = $1 AND fact_key = 'industry'",
      [person.id],
    );
    expect(values).toEqual([{ employer_key: null }]);
    await recompute();
    expect(await company('acme.example')).toMatchObject({ personCount: 1, enrichedCount: 1, facts: {} });
  });

  it('T17.12 confirm: the values vote for the new company, the decision sends the recompute; clear: one unknown row per fact, which neither votes nor counts in known', async () => {
    const confirmed = await enriched({ facts: { industry: choice('saas') }, at: at(9) });
    const cleared = await enriched({
      facts: { industry: choice('fintech'), competitor_tool: list('Flowpine') },
      at: at(9),
    });
    for (const person of [confirmed, cleared]) {
      await setOverride(
        exec,
        { personId: person.id, field: 'employer', entry: employerOverride('Globex', 'globex.example'), actor: owner },
        { now: at(5) },
      );
    }
    const jobs = new RecordingJobSink();
    const from = { name: 'Acme', domain: 'acme.example' };
    const to = { name: 'Globex', domain: 'globex.example' };
    await setOverride(
      exec,
      { personId: confirmed.id, field: 'company_facts', entry: [decision('confirm', from, to, at(4))], actor: owner },
      { jobs, now: at(4) },
    );
    expect(jobs.names()).toEqual(['companies.recompute']);
    jobs.clear();
    await setOverride(
      exec,
      { personId: cleared.id, field: 'company_facts', entry: [decision('clear', from, to, at(4))], actor: owner },
      { jobs, now: at(4) },
    );
    expect(jobs.names()).toEqual(['companies.recompute']);
    const { rows: unknownRows } = await superuser.query(
      "SELECT fact_key, value_norm FROM person_fact_values WHERE person_id = $1 AND scope = 'company' ORDER BY fact_key",
      [cleared.id],
    );
    expect(unknownRows).toEqual([
      { fact_key: 'competitor_tool', value_norm: 'unknown' },
      { fact_key: 'industry', value_norm: 'unknown' },
    ]);
    await recompute();
    expect((await company('globex.example'))?.facts).toEqual({
      industry: { type: 'choice', value: 'saas', voters: 2, known: 1 },
    });
  });

  it('T17.12 two successive changes A → B → C, both confirmed: the value votes for C; an enrichment current at C replaces the values', async () => {
    const person = await enriched({ facts: { industry: choice('saas') }, at: at(9) });
    const acmeRef = { name: 'Acme', domain: 'acme.example' };
    const globexRef = { name: 'Globex', domain: 'globex.example' };
    const initechRef = { name: 'Initech', domain: 'initech.example' };
    await setOverride(
      exec,
      { personId: person.id, field: 'employer', entry: employerOverride('Globex', 'globex.example'), actor: owner },
      { now: at(8) },
    );
    await setOverride(
      exec,
      {
        personId: person.id,
        field: 'company_facts',
        entry: [decision('confirm', acmeRef, globexRef, at(7))],
        actor: owner,
      },
      { now: at(7) },
    );
    await setOverride(
      exec,
      { personId: person.id, field: 'employer', entry: employerOverride('Initech', 'initech.example'), actor: owner },
      { now: at(6) },
    );
    await setOverride(
      exec,
      {
        personId: person.id,
        field: 'company_facts',
        entry: [decision('confirm', acmeRef, globexRef, at(7)), decision('confirm', globexRef, initechRef, at(5))],
        actor: owner,
      },
      { now: at(5) },
    );
    await recompute();
    expect((await rows()).map((row) => row.key)).toEqual(['initech.example']);
    expect((await company('initech.example'))?.facts.industry).toMatchObject({ value: 'saas', known: 1 });

    // A new enrichment at Initech becomes current: its values replace the earlier ones, nothing is pending.
    await setOverride(exec, { personId: person.id, field: 'employer', entry: null, actor: owner }, { now: at(4) });
    await apply(person.id, { type: 'relaunched', actor: owner });
    await enrich(person.id, { employer: initech, facts: { industry: choice('fintech') }, at: at(3) });
    const { rows: facts } = await superuser.query(
      'SELECT employer_key, company_facts_pending FROM person_facts WHERE person_id = $1',
      [person.id],
    );
    expect(facts).toEqual([{ employer_key: 'initech.example', company_facts_pending: false }]);
    await recompute();
    expect((await company('initech.example'))?.facts.industry).toMatchObject({ value: 'fintech', known: 1 });
  });

  it('T17.12 (point 49) a confirm toward an employer without key moves the values: they count for no company', async () => {
    const person = await enriched({ facts: { industry: choice('saas') }, at: at(9) });
    const nowhere = { name: '!!!', domain: null };
    await setOverride(
      exec,
      { personId: person.id, field: 'employer', entry: { value: nowhere }, actor: owner },
      { now: at(8) },
    );
    await setOverride(
      exec,
      {
        personId: person.id,
        field: 'company_facts',
        entry: [
          {
            decision: 'confirm',
            from_employer_key: 'acme.example',
            from_employers: [{ name: 'Acme', domain: 'acme.example' }],
            to_employer_key: null,
            to_employer: nowhere,
            by: owner,
            at: iso(at(7)),
          },
        ],
        actor: owner,
      },
      { now: at(7) },
    );
    const { rows: values } = await superuser.query(
      "SELECT employer_key FROM person_fact_values WHERE person_id = $1 AND fact_key = 'industry'",
      [person.id],
    );
    expect(values).toEqual([{ employer_key: null }]);
    const { rows: facts } = await superuser.query(
      'SELECT employer_key, company_facts_pending FROM person_facts WHERE person_id = $1',
      [person.id],
    );
    expect(facts).toEqual([{ employer_key: null, company_facts_pending: false }]);
    await recompute();
    expect(await rows()).toEqual([]);
  });

  it('T17.12 (point 49) a confirm keeps an observation of the earlier employer more recent than itself: it votes for that employer', async () => {
    const person = await enriched({ facts: { industry: choice('saas') }, at: at(9) });
    const acmeRef = { name: 'Acme', domain: 'acme.example' };
    const globexRef = { name: 'Globex', domain: 'globex.example' };
    await setOverride(
      exec,
      { personId: person.id, field: 'employer', entry: employerOverride('Globex', 'globex.example'), actor: owner },
      { now: at(8) },
    );
    await setOverride(
      exec,
      {
        personId: person.id,
        field: 'company_facts',
        entry: [decision('confirm', acmeRef, globexRef, at(7))],
        actor: owner,
      },
      { now: at(7) },
    );
    // Back at Acme: the correction removed, a new enrichment at Acme, observed after the decision.
    await setOverride(exec, { personId: person.id, field: 'employer', entry: null, actor: owner }, { now: at(6.5) });
    await apply(person.id, { type: 'relaunched', actor: owner });
    await enrich(person.id, { employer: acme, facts: { industry: choice('fintech') }, at: at(6) });
    const { rows: values } = await superuser.query(
      "SELECT value_norm, employer_key FROM person_fact_values WHERE person_id = $1 AND fact_key = 'industry'",
      [person.id],
    );
    expect(values).toEqual([{ value_norm: 'fintech', employer_key: 'acme.example' }]);
    await recompute();
    expect((await company('acme.example'))?.facts.industry).toMatchObject({ value: 'fintech', known: 1 });
    expect(await company('globex.example')).toBeUndefined();
  });

  // T17.12 in the filter fact.<key> of the list of people (fiche 19): apps/api/src/people/people.int.test.ts.
});

describe('the scores of a company by target profile (T17.13, #107)', () => {
  it('T17.13 best_rank, high_count and medium_count on the people in done; a profile without an up-to-date score is absent', async () => {
    await enriched({ scores: { p1: 'high', p2: 'low' } });
    await enriched({ scores: { p1: 'medium' } });
    await enriched({ scores: { p1: 'high' } });
    await enriched({ employer: globex, scores: { p2: 'unknown' } });
    await recompute();
    expect((await company('acme.example'))?.profileScores).toEqual({
      [p1]: { best_rank: 3, high_count: 2, medium_count: 1 },
      [p2]: { best_rank: 1, high_count: 0, medium_count: 0 },
    });
    expect((await company('globex.example'))?.profileScores).toEqual({
      [p2]: { best_rank: 0, high_count: 0, medium_count: 0 },
    });
  });

  it('T17.13 a score to recompute (older version), a score of an archived profile and a score of a person to_review do not count', async () => {
    const p3 = (await makeTargetProfile(exec, { name: 'Third', displayOrder: 3 })).profile.id;
    const person = await makePerson(exec);
    await makeEnrichment(
      exec,
      {
        personId: person.id,
        configVersion: 1,
        payload: makePayload({
          profile_scores: { [p1]: { level: 'high' }, [p2]: { level: 'high' }, [p3]: { level: 'high' } },
        }),
        profileVersions: { [p1]: 1, [p2]: 1, [p3]: 1 },
      },
      { now: at(9) },
    );
    // A person to_review keeps the scores of its current enrichment in its projections (E14, then E7): not counted.
    const reviewed = await enriched({ scores: { p1: 'medium' }, at: at(9) });
    await apply(reviewed.id, { type: 'relaunched', actor: owner });
    await enrich(reviewed.id, { scores: { p1: 'medium' }, reviewState: 'to_review', at: at(8) });
    await recompute();
    expect(Object.keys((await company('acme.example'))?.profileScores ?? {}).sort()).toEqual(
      [String(p1), String(p2), String(p3)].sort(),
    );
    // A new version of p2 (its scores to recompute) and p3 archived.
    await makeTargetProfileVersion(exec, p2, { name: 'Builders v2' });
    await superuser.query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [p3, iso(NOW)]);
    await recompute();
    expect((await company('acme.example'))?.profileScores).toEqual({
      [p1]: { best_rank: 3, high_count: 1, medium_count: 0 },
    });
    // Back to the version 1 for the other tests.
    await superuser.query('UPDATE target_profiles SET current_version = 1, current_name = $2 WHERE id = $1', [
      p2,
      'Builders',
    ]);
    await superuser.query('DELETE FROM target_profile_versions WHERE profile_id = $1 AND version = 2', [p2]);
  });

  it('T17.13 a correction of a score counts by its effective value, and sends the recompute (T17.15)', async () => {
    const person = await enriched({ scores: { p1: 'low' } });
    const jobs = new RecordingJobSink();
    await setOverride(
      exec,
      {
        personId: person.id,
        field: `profiles.${p1}`,
        entry: { level: 'high', reason: null, profile_version: 1 },
        actor: owner,
      },
      { jobs },
    );
    expect(jobs.names()).toEqual(['companies.recompute']);
    await recompute();
    expect((await company('acme.example'))?.profileScores).toEqual({
      [p1]: { best_rank: 3, high_count: 1, medium_count: 0 },
    });
  });
});

describe('the events that send companies.recompute (T17.5, T17.15, model §4.3)', () => {
  it('T17.5 the exclusion of a person and a correction of the employer send it; after it, the companies follow', async () => {
    const excluded = await enriched({ employer: acme });
    const moved = await enriched({ employer: acme });
    await recompute();
    let jobs = new RecordingJobSink();
    await excludePerson(exec, excluded.id, { jobs });
    expect(jobs.names()).toEqual(['companies.recompute']);
    jobs = new RecordingJobSink();
    await setOverride(
      exec,
      { personId: moved.id, field: 'employer', entry: employerOverride('Globex', 'globex.example'), actor: owner },
      { jobs },
    );
    expect(jobs.names()).toEqual(['companies.recompute']);
    await recompute();
    expect((await rows()).map((row) => [row.key, row.personCount])).toEqual([['globex.example', 1]]);
  });

  it('T17.5 E13 (to_review → done with a current enrichment) and E14 (relaunch of a person in done) send it: the person votes, then no longer', async () => {
    const person = await enriched({ facts: { industry: choice('saas') }, at: at(9) });
    // E14 then E7: to_review with its current enrichment.
    await apply(person.id, { type: 'relaunched', actor: owner });
    const toReview = await enrich(person.id, {
      facts: { industry: choice('fintech') },
      reviewState: 'to_review',
      at: at(8),
    });
    await recompute();
    expect((await company('acme.example'))?.facts).toEqual({});
    expect(await apply(person.id, { type: 'review_hidden', enrichmentId: toReview.id, actor: owner })).toEqual([
      'companies.recompute',
    ]);
    await recompute();
    expect((await company('acme.example'))?.facts.industry).toMatchObject({ value: 'saas', voters: 1 });
    expect(await apply(person.id, { type: 'relaunched', actor: owner })).toEqual(['companies.recompute']);
    await recompute();
    expect(await company('acme.example')).toMatchObject({ enrichedCount: 0, facts: {}, profileScores: {} });
  });

  it('T17.5 E11 (requalification of a person in done) sends it', async () => {
    const person = await enriched({ employer: acme });
    await makeConfigVersion(exec, { version: 2, config: testConfig() });
    try {
      expect(await apply(person.id, { type: 'requalified', publishedVersion: 2, activeProfiles: [] })).toEqual([
        'companies.recompute',
      ]);
    } finally {
      await superuser.query('DELETE FROM config_versions WHERE version = 2');
    }
  });

  it('T17.5 E14 on a person skipped, E13 without a current enrichment and E14 on a person done without employer send nothing', async () => {
    const skipped = await makePerson(exec);
    await skipPerson(exec, skipped.id);
    expect(await apply(skipped.id, { type: 'relaunched', actor: owner })).toEqual([]);

    const reviewed = await makePerson(exec);
    const toReview = await enrich(reviewed.id, { reviewState: 'to_review' });
    expect(await apply(reviewed.id, { type: 'review_hidden', enrichmentId: toReview.id, actor: owner })).toEqual([]);

    const jobs = new RecordingJobSink();
    const without = await enriched({ employer: 'unknown', jobs });
    // E6 sends it whatever the employer (model §4.3); E14 leaving done without a key does not.
    expect(jobs.names()).toEqual(['companies.recompute']);
    expect(await apply(without.id, { type: 'relaunched', actor: owner })).toEqual([]);
  });

  it('T17.15 E7 and E8 in to_review send nothing: they write no projection', async () => {
    const jobs = new RecordingJobSink();
    // E7: a pending person saved to_review.
    await enriched({ reviewState: 'to_review', jobs });
    expect(jobs.names()).toEqual([]);
    // E8 in to_review: the profile changed during the lock.
    const person = await makePerson(exec);
    await superuser.query('UPDATE people SET profile_updated_at = $2 WHERE id = $1', [person.id, iso(at(9.95))]);
    await enrich(person.id, { reviewState: 'to_review', at: at(9.9), jobs });
    const { rows: state } = await superuser.query('SELECT enrich_state FROM people WHERE id = $1', [person.id]);
    expect(state).toEqual([{ enrich_state: 'pending' }]);
    expect(jobs.names()).toEqual([]);
  });

  it('T17.15 a correction of a profile score that changes effective_level sends it; a company_facts decision sends it', async () => {
    const person = await enriched({ facts: { industry: choice('saas') }, scores: { p2: 'medium' }, at: at(9) });
    const jobs = new RecordingJobSink();
    const score = { level: 'high', reason: 'Met at a fair.', profile_version: 1 };
    await setOverride(exec, { personId: person.id, field: `profiles.${p2}`, entry: score, actor: owner }, { jobs });
    expect(jobs.names()).toEqual(['companies.recompute']);

    await setOverride(
      exec,
      { personId: person.id, field: 'employer', entry: employerOverride('Globex', 'globex.example'), actor: owner },
      { now: at(5) },
    );
    jobs.clear();
    await setOverride(
      exec,
      {
        personId: person.id,
        field: 'company_facts',
        entry: [
          decision(
            'confirm',
            { name: 'Acme', domain: 'acme.example' },
            { name: 'Globex', domain: 'globex.example' },
            at(4),
          ),
        ],
        actor: owner,
      },
      { jobs, now: at(4) },
    );
    expect(jobs.names()).toEqual(['companies.recompute']);
  });
});
