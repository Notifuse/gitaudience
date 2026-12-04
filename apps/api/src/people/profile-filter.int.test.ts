import { randomUUID } from 'node:crypto';
import {
  jobDataSchemas,
  type PersonListView,
  personListViewSchema,
  savedFilterListViewSchema,
  savedFilterViewSchema,
  searchPeopleOutputSchema,
} from '@gitaudience/shared';
import {
  makeEnrichment,
  makePayload,
  makePerson,
  makePersonEmail,
  makeTargetProfileVersion,
  removePersonEmail,
  setOverride,
} from '@test/factories/index.js';
import { TEST_ROOT_EMAIL } from '@test/support/api.js';
import { publishV1, testConfig, testDraftProfiles } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { makeJob } from '@test/support/jobs.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { PeopleBulkJobs } from './bulk.jobs.js';
import { PeopleService } from './people.service.js';

/**
 * T19.22 (+ T19.21 extension): profileFilterSchema (`levels`, `stale_only`),
 * `PersonListItem.profiles` (`reason`, `source`, E21), `page_size` (10|25|50),
 * `saved_filters`, `people.bulk` legacy & extended, MCP `search_people` unchanged,
 * and CSV export sorted by profile (#150).
 */

let t: EnrichmentTest;
let owner: number;
let founders: number;
let agencies: number;

const superuser = () => t.db.pool('superuser');

beforeAll(async () => {
  t = await startEnrichmentTest();
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [
    TEST_ROOT_EMAIL,
  ]);
  owner = rows[0]?.id ?? 0;
});
afterAll(async () => t.close());
beforeEach(async () => {
  await t.reset({ publish: false });
  await superuser().query('TRUNCATE saved_filters, companies, labels RESTART IDENTITY');
  await superuser().query(`DELETE FROM pgboss.job WHERE name = 'people.bulk'`);
  await publishV1(t.api, t.owner, superuser(), { ...testConfig(), draft_profiles: testDraftProfiles() });
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY display_order');
  founders = rows[0]?.id ?? 0;
  agencies = rows[1]?.id ?? 0;
});

async function list(query = ''): Promise<PersonListView> {
  const response = await t.api.request('GET', `/api/projects/${t.slug}/people${query}`, { cookie: t.owner });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return personListViewSchema.parse(JSON.parse(text));
}

describe('T19.22 profile filters, reason/source, page_size, saved filters, bulk and MCP isolation (#150)', () => {
  it('T19.22 filters levels/stale_only/unknown vs unscored, exposes reason/source with E21 masking, paginates with page_size, preserves MCP contract and CSV columns', async () => {
    await makeTargetProfileVersion(t.writer, founders, {
      name: 'Founders v2',
      description: 'Founders',
      focus: [{ fact_key: 'roles', option_key: 'founder' }],
    });

    const hiddenEmail = 'secret.reason@example.test';
    const add = async (opts: {
      login: string;
      starred: string;
      level?: 'high' | 'medium' | 'low' | 'unknown';
      version?: number;
      reason?: string;
    }) => {
      const person = await makePerson(t.writer, {
        login: opts.login,
        firstStarredAt: new Date(opts.starred),
      });
      if (opts.level !== undefined) {
        await makeEnrichment(t.writer, {
          personId: person.id,
          payload: makePayload({
            profile_scores: {
              [founders]: {
                level: opts.level,
                ...(opts.reason === undefined ? {} : { reason: opts.reason }),
              },
            },
          }),
          profileVersions: { [founders]: opts.version ?? 2 },
        });
      }
      return person;
    };

    const pHigh = await add({
      login: 'u_high',
      starred: '2026-09-05T00:00:00Z',
      level: 'high',
      version: 2,
      reason: `Reachable at ${hiddenEmail} and founder`,
    });
    await makePersonEmail(t.writer, { personId: pHigh.id, emailNorm: hiddenEmail });
    await removePersonEmail(t.writer, { personId: pHigh.id, emailNorm: hiddenEmail, actor: owner });

    const pMed = await add({
      login: 'u_med',
      starred: '2026-09-04T00:00:00Z',
      level: 'medium',
      version: 2,
      reason: 'Senior eng lead',
    });
    // Override without reason -> reason is null, source is 'override'
    await setOverride(t.writer, {
      personId: pMed.id,
      field: `profiles.${founders}`,
      entry: { level: 'medium', reason: null, profile_version: 2 },
      actor: owner,
    });

    await add({
      login: 'u_unk',
      starred: '2026-09-03T00:00:00Z',
      level: 'unknown',
      version: 2,
    });
    await add({
      login: 'u_stale',
      starred: '2026-09-02T00:00:00Z',
      level: 'high',
      version: 1,
      reason: 'Old version high',
    });
    await add({ login: 'u_unscored', starred: '2026-09-01T00:00:00Z' });

    // 1. Fresh high+medium excludes stale high
    const hm = await list(
      `?filter=${encodeURIComponent(JSON.stringify({ profiles: { [founders]: { min: 'medium', fresh_only: true } } }))}&sort=profile:${founders}`,
    );
    expect(hm.items.map((p) => p.login)).toEqual(['u_high', 'u_med']);
    expect(hm.items[0]?.profiles[String(founders)]).toEqual({
      level: 'high',
      stale: false,
      reason: 'Reachable at [email removed] and founder',
      source: 'agent',
    });
    expect(hm.items[1]?.profiles[String(founders)]).toEqual({
      level: 'medium',
      stale: false,
      reason: null,
      source: 'override',
    });

    // 2. Medium-only fresh
    const medOnly = await list(
      `?filter=${encodeURIComponent(JSON.stringify({ profiles: { [founders]: { levels: ['medium'], fresh_only: true } } }))}`,
    );
    expect(medOnly.items.map((p) => p.login)).toEqual(['u_med']);

    // 3. Stale-only
    const staleOnly = await list(
      `?filter=${encodeURIComponent(JSON.stringify({ profiles: { [founders]: { stale_only: true } } }))}`,
    );
    expect(staleOnly.items.map((p) => p.login)).toEqual(['u_stale']);
    expect(staleOnly.items[0]?.profiles[String(founders)]?.stale).toBe(true);

    // 4. levels: ['unknown'] matches rank-0 row u_unk, NOT unscored u_unscored
    const unkOnly = await list(
      `?filter=${encodeURIComponent(JSON.stringify({ profiles: { [founders]: { levels: ['unknown'] } } }))}`,
    );
    expect(unkOnly.items.map((p) => p.login)).toEqual(['u_unk']);

    // 5. page_size=10 vs default 50; add 12 unscored people so total=17 and page_size=10 produces 2 pages
    for (let i = 0; i < 12; i += 1) {
      await add({ login: `extra_${i}`, starred: `2026-08-${String(10 + i).padStart(2, '0')}T00:00:00Z` });
    }
    const p10 = await list(`?sort=profile:${founders}&page=1&page_size=10`);
    expect(p10.total).toBe(17);
    expect(p10.pageSize).toBe(10);
    expect(p10.pages).toBe(2);
    expect(p10.items).toHaveLength(10);
    const p10Page2 = await list(`?sort=profile:${founders}&page=2&page_size=10`);
    expect(p10Page2.items).toHaveLength(7);

    const badSize = await t.api.request('GET', `/api/projects/${t.slug}/people?page_size=15`, { cookie: t.owner });
    expect(badSize.status).toBe(400);

    // 6. Saved filter round-trip with levels and stale_only + archived profile detection
    const createSf = await t.api.request('POST', `/api/projects/${t.slug}/saved-filters`, {
      cookie: t.owner,
      body: { name: 'Medium fresh', filter: { profiles: { [founders]: { levels: ['medium'], fresh_only: true } } } },
    });
    expect(createSf.status).toBe(201);
    const sfCreated = savedFilterViewSchema.parse(await createSf.json());
    expect(sfCreated.count).toBe(1);
    expect(sfCreated.filter).toEqual({ profiles: { [founders]: { levels: ['medium'], fresh_only: true } } });

    const createStaleSf = await t.api.request('POST', `/api/projects/${t.slug}/saved-filters`, {
      cookie: t.owner,
      body: { name: 'Stale agencies', filter: { profiles: { [agencies]: { stale_only: true } } } },
    });
    expect(createStaleSf.status).toBe(201);
    await superuser().query('UPDATE target_profiles SET archived_at = now() WHERE id = $1', [agencies]);

    const listSf = await t.api.request('GET', `/api/projects/${t.slug}/saved-filters`, { cookie: t.owner });
    expect(listSf.status).toBe(200);
    const sfs = savedFilterListViewSchema.parse(await listSf.json());
    const archivedSf = sfs.items.find((item) => item.name === 'Stale agencies');
    expect(archivedSf?.count).toBeNull();
    expect(archivedSf?.problems).toEqual([{ kind: 'profile', key: String(agencies) }]);

    // 7. people.bulk handler accepts both legacy where (no ranks/staleVersion) and extended where (levels/stale_only)
    const bulkJobs = new PeopleBulkJobs(t.api.app.get(UnitOfWork), {} as never, t.api.clock, {
      labelId: () => randomUUID(),
    } as never);
    const { rows: runRows } = await superuser().query<{ id: number }>(
      `INSERT INTO sync_runs (project_id, kind, status, expected, done, started_at, detail)
       VALUES ($1, 'bulk', 'running', 1, 0, now(), '{"action":"label"}'::jsonb) RETURNING id`,
      [t.projectId],
    );
    const runId = runRows[0]?.id ?? 0;
    const legacyData = jobDataSchemas['people.bulk'].parse({
      project_id: t.projectId,
      run_id: runId,
      action: 'label',
      label: 'bulk-legacy',
      actor: owner,
      where: {
        population: 'audience',
        profiles: [{ profileId: founders, minRank: 3, freshVersion: 2 }],
        search: { kind: 'none' },
      },
    });
    await bulkJobs.bulk(makeJob('people.bulk', legacyData));
    const labeled = await list(`?filter=${encodeURIComponent(JSON.stringify({ labels: ['bulk-legacy'] }))}`);
    expect(labeled.items.map((p) => p.login)).toEqual(['u_high']);

    const { rows: runRows2 } = await superuser().query<{ id: number }>(
      `INSERT INTO sync_runs (project_id, kind, status, expected, done, started_at, detail)
       VALUES ($1, 'bulk', 'running', 1, 0, now(), '{"action":"label"}'::jsonb) RETURNING id`,
      [t.projectId],
    );
    const extendedData = jobDataSchemas['people.bulk'].parse({
      project_id: t.projectId,
      run_id: runRows2[0]?.id ?? 0,
      action: 'label',
      label: 'bulk-stale',
      actor: owner,
      where: {
        population: 'audience',
        profiles: [{ profileId: founders, minRank: null, ranks: null, freshVersion: null, staleVersion: 2 }],
        search: { kind: 'none' },
      },
    });
    await bulkJobs.bulk(makeJob('people.bulk', extendedData));
    const labeledStale = await list(`?filter=${encodeURIComponent(JSON.stringify({ labels: ['bulk-stale'] }))}`);
    expect(labeledStale.items.map((p) => p.login)).toEqual(['u_stale']);

    // 8. MCP search_people returns strictly { level, stale } (NO reason, NO source)
    const peopleService = t.api.app.get(PeopleService);
    const mcp = searchPeopleOutputSchema.parse(
      await peopleService.searchPeople(
        { projectId: t.projectId, tokenId: 1, scope: 'read' },
        { filter: { profiles: { [String(founders)]: 'high' } }, limit: 10 },
      ),
    );
    expect(mcp.people.length).toBeGreaterThan(0);
    const mcpScore = mcp.people[0]?.profiles[String(founders)] as Record<string, unknown>;
    expect(Object.keys(mcpScore).sort()).toEqual(['level', 'stale']);

    // 9. T19.21 extension: CSV export sorted by profile:<id> keeps Profile: <name> level-only column (no reason column)
    const csvRes = await t.api.request(
      'GET',
      `/api/projects/${t.slug}/export.csv?sort=profile:${founders}&filter=${encodeURIComponent(
        JSON.stringify({ profiles: { [founders]: { min: 'medium', fresh_only: true } } }),
      )}`,
      { cookie: t.owner },
    );
    expect(csvRes.status).toBe(200);
    const csv = await csvRes.text();
    const header = csv.split('\r\n')[0] ?? '';
    expect(header).toContain('Profile: Founders v2');
    expect(header).not.toContain('reason');
    expect(csv).not.toContain(hiddenEmail);
    const dataLines = csv
      .split('\r\n')
      .slice(1)
      .filter((line) => line.length > 0);
    expect(dataLines).toHaveLength(2);
    expect(dataLines[0]).toContain('u_high');
    expect(dataLines[1]).toContain('u_med');
  });
});
