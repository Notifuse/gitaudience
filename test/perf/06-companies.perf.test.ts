import { createDb, withTransaction } from '@gitaudience/db';
import {
  type CompanyAudience,
  type CompanyFilter,
  companyRecomputation,
  readBestStargazers,
  readCompaniesTotals,
  readCompany,
  readCompanyChoiceCounts,
  readCompanyPage,
  readCompanyPeople,
  readCompanyRepos,
  readCompanyTopValues,
  readPeopleRepos,
  readUpToDateScores,
} from '@gitaudience/db/companies/read';
import { recomputeCompanies } from '@gitaudience/db/companies/write';
import { readConfigSettings, readConfigVersion } from '@gitaudience/db/config/read';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  accessNodes,
  captured,
  closePerfPools,
  type Explained,
  explain,
  nodes,
  perfPool,
  queryOf,
  report,
  reportPlan,
  reportTime,
  timed,
} from './support.js';

/**
 * The companies on the CI set (fiche 17): the enrichments written by the
 * generator (v16 step 10: the configuration of the world, its employers and
 * their `company` facts, the scores of the active profiles). T17.7 (the full
 * recomputation, its plan on the partial index of the company values) and
 * T17.11 (the routes of the screen with the api role).
 */

const NOW = new Date('2026-11-17T00:00:00.000Z');

let worker: pg.Pool;
let api: pg.Pool;
let superuser: pg.Pool;
let projectId = 0;
let largest: string;
let compareRepo: number | null = null;
let filter: { key: string; type: 'choice'; value: string } | null = null;

beforeAll(async () => {
  worker = perfPool('worker', 4);
  api = perfPool('api', 4);
  superuser = perfPool('superuser');
  const { rows: proj } = await superuser.query<{ id: number }>('SELECT id FROM projects ORDER BY id LIMIT 1');
  projectId = proj[0]?.id ?? 0;
  const { rows } = await superuser.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM person_facts WHERE project_id = $1 AND enrich_state = 'done' AND employer_key IS NOT NULL`,
    [projectId],
  );
  report({ test: 'T17.7', kind: 'setup', doneWithEmployer: rows[0]?.n ?? 0 });
});
afterAll(closePerfPools);

/** Whether a node of the plan reads this index (an index scan, an index-only scan or a bitmap index scan). */
function usesIndex(explained: Explained, index: string): boolean {
  return nodes(explained.plan).some((node) => node['Index Name'] === index);
}

/** The full reads of a relation in a plan. */
function seqScans(explained: Explained, relation: string): string[] {
  return accessNodes(explained.plan).filter((node) => node === `Seq Scan ${relation}`);
}

describe('T17.7 the full recomputation of the companies on the CI set', () => {
  it('T17.7 facts of the companies and scores by profile included, in a few seconds; the votes read the covering partial index person_fact_values (project_id, fact_key, person_id) INCLUDE (employer_key, value_norm, value_display) WHERE scope = company, never the whole table', async () => {
    const plan = await explain(worker, queryOf(companyRecomputation(projectId)));
    expect(usesIndex(plan, 'person_fact_values_company')).toBe(true);
    expect(seqScans(plan, 'person_fact_values')).toEqual([]);
    const start = performance.now();
    const result = await withTransaction(worker, (client) => recomputeCompanies(createDb(client), projectId, NOW));
    const ms = Math.round(performance.now() - start);
    const { rows } = await superuser.query<{ n: number; facts: number; scores: number }>(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE facts <> '{}')::int AS facts,
              count(*) FILTER (WHERE profile_scores <> '{}')::int AS scores FROM companies WHERE project_id = $1`,
      [projectId],
    );
    report({ test: 'T17.7', kind: 'recompute', ms, planMs: Math.round(plan.executionMs), ...result, ...rows[0] });
    // The employers of the world (about one for five people with an employer, fiche 23).
    expect(rows[0]?.n).toBeGreaterThan(1000);
    expect(rows[0]?.facts).toBeGreaterThan(0);
    expect(rows[0]?.scores).toBeGreaterThan(0);
    const { rows: top } = await superuser.query<{
      key: string;
      facts: Record<string, { type: string; value?: string }>;
    }>('SELECT key, facts FROM companies WHERE project_id = $1 ORDER BY person_count DESC, key LIMIT 1', [projectId]);
    largest = top[0]?.key ?? '';
    const choice = Object.entries(top[0]?.facts ?? {}).find(([, fact]) => fact.type === 'choice');
    if (choice !== undefined) filter = { key: choice[0], type: 'choice', value: choice[1].value ?? '' };
    const { rows: repos } = await superuser.query<{ id: number }>(
      `SELECT id FROM compare_repos WHERE project_id = $1 AND github_repo_id IS NOT NULL ORDER BY id LIMIT 1`,
      [projectId],
    );
    compareRepo = repos[0]?.id ?? null;
  });
});

describe('T17.11 the routes of the screen Entreprises on the CI set (api role)', () => {
  const all: CompanyAudience = { kind: 'all' };
  const page = { limit: 50, offset: 0 };
  const listOf = (audience: CompanyAudience, facts: CompanyFilter['facts'] = []) =>
    ({ search: '', audience, facts, min: 1 }) satisfies CompanyFilter;

  /** The plans of every statement a read sends, with the api role (its statement_timeout applies). */
  async function plans<T>(run: (db: ReturnType<typeof createDb>) => Promise<T>) {
    const { result, queries } = await captured('api', run);
    const explained: Explained[] = [];
    for (const query of queries) explained.push(await explain(api, query));
    return { result, explained };
  }

  async function measured(name: string, run: () => Promise<unknown>) {
    reportTime('T17.11', name, await timed(run));
  }

  it('T17.11 the list (whole audience, a comparison repository, with and without fact.<key>), page 1, with its repositories and best stargazers', async () => {
    const audiences: Array<[string, CompanyAudience]> = [['all', all]];
    if (compareRepo !== null) {
      const { rows } = await superuser.query<{ github_repo_id: number }>(
        'SELECT github_repo_id FROM compare_repos WHERE id = $1',
        [compareRepo],
      );
      audiences.push(['compare', { kind: 'compare', githubRepoId: rows[0]?.github_repo_id ?? null }]);
    }
    for (const [name, audience] of audiences) {
      const variants: Array<[string, CompanyFilter]> = [[name, listOf(audience)]];
      if (filter !== null) variants.push([`${name} fact`, listOf(audience, [{ ...filter, match: 'value' }])]);
      for (const [label, list] of variants) {
        const { result, explained } = await plans((db) => readCompanyPage(db, projectId, list, page));
        for (const statement of explained) expect(seqScans(statement, 'person_fact_values'), label).toEqual([]);
        const keys = result.rows.map((row) => row.key);
        // The repositories of a page: one probe per person and repository, never every star read of its people.
        const repos = await plans((db) => readCompanyRepos(db, projectId, keys));
        for (const statement of repos.explained) {
          expect(seqScans(statement, 'audience_stars'), `${label}: repos`).toEqual([]);
          expect(seqScans(statement, 'stars'), `${label}: repos`).toEqual([]);
          expect(
            usesIndex(statement, 'stars_active_key') ||
              usesIndex(statement, 'audience_stars_repo_id_project_id_person_id'),
            `${label}: repos by (repo_id, project_id, person_id)`,
          ).toBe(true);
        }
        // The best stargazer of the page: the scores by the primary key of person_profile_scores.
        const best = await plans((db) => readBestStargazers(db, projectId, keys, audience));
        for (const statement of best.explained) {
          expect(seqScans(statement, 'person_profile_scores'), `${label}: best`).toEqual([]);
          expect(usesIndex(statement, 'person_profile_scores_pkey'), `${label}: best`).toBe(true);
        }
        reportPlan('T17.11', `list ${label}`, [...explained, ...repos.explained, ...best.explained]);
        await measured(`list ${label}`, async () => {
          const db = createDb(api);
          const found = await readCompanyPage(db, projectId, list, page);
          const pageKeys = found.rows.map((row) => row.key);
          await readBestStargazers(db, projectId, pageKeys, audience);
          await readCompanyRepos(db, projectId, pageKeys);
        });
      }
    }
  });

  it('T17.11 the summary: totals, the cards of every choice fact and the values of every text and list fact, one query each', async () => {
    const db = createDb(worker);
    const settings = await readConfigSettings(db, projectId);
    const facts = ((await readConfigVersion(db, projectId, settings.configVersion ?? 0))?.config.facts ?? []).filter(
      (fact) => fact.scope === 'company',
    );
    const choices = facts.filter((fact) => fact.type === 'choice').map((fact) => fact.key);
    const texts = facts.flatMap((fact) =>
      fact.type === 'text' || fact.type === 'list' ? [{ key: fact.key, type: fact.type }] : [],
    );
    const { explained } = await plans(async (reader) => {
      await readCompaniesTotals(reader, projectId);
      await readCompanyChoiceCounts(reader, projectId, choices);
      await readCompanyTopValues(reader, projectId, texts, 20);
    });
    expect(explained).toHaveLength(3);
    reportPlan('T17.11', 'summary', explained);
    await measured('summary', async () => {
      const reader = createDb(api);
      await readCompaniesTotals(reader, projectId);
      await readCompanyChoiceCounts(reader, projectId, choices);
      await readCompanyTopValues(reader, projectId, texts, 20);
    });
  });

  it('T17.11 the panel of the largest company: its people by person_facts (project_id, employer_key), their repositories and scores', async () => {
    expect(largest).not.toBe('');
    const company = await plans((db) => readCompany(db, projectId, largest, all));
    const people = await plans((db) => readCompanyPeople(db, projectId, largest, all, 10));
    for (const statement of [...company.explained, ...people.explained]) {
      expect(seqScans(statement, 'person_facts'), 'panel').toEqual([]);
      expect(usesIndex(statement, 'person_facts_project_employer_key'), 'panel').toBe(true);
    }
    const ids = people.result.map((person) => person.personId);
    const repos = await plans((db) => readPeopleRepos(db, projectId, ids));
    for (const statement of repos.explained) {
      expect(seqScans(statement, 'audience_stars'), 'panel repos').toEqual([]);
      expect(seqScans(statement, 'stars'), 'panel repos').toEqual([]);
    }
    reportPlan('T17.11', 'panel', [...company.explained, ...people.explained, ...repos.explained]);
    await measured('panel', async () => {
      const db = createDb(api);
      await readCompany(db, projectId, largest, all);
      const found = await readCompanyPeople(db, projectId, largest, all, 10);
      await readCompanyRepos(db, projectId, [largest]);
      await readPeopleRepos(
        db,
        projectId,
        found.map((person) => person.personId),
      );
      await readUpToDateScores(
        db,
        projectId,
        found.map((person) => person.personId),
      );
    });
  });
});
