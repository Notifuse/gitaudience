import { recomputeCompanies } from '@gitaudience/db/companies/write';
import {
  type CompanyListView,
  companyListViewSchema,
  type StoredFactValue,
  type StoredPayload,
} from '@gitaudience/shared';
import {
  ensureDefaultProjectId,
  makeAudienceStar,
  makeCompareRepo,
  makeEnrichment,
  makeGithubRepo,
  makePayload,
  makePerson,
  makePersonEmail,
  makeProject,
  makeStarredRead,
  makeTargetProfile,
  makeTargetProfileVersion,
  removePersonEmail,
  setOverride,
} from '@test/factories/index.js';
import { TEST_ROOT_EMAIL } from '@test/support/api.js';
import { publishV1, testConfig, testDraftProfiles } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * T17.19: `GET /api/projects/:slug/companies` filtered and sorted by target profile,
 * profile_slice (5 slices) and people_filter (#150).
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
  await superuser().query('TRUNCATE companies RESTART IDENTITY');
  await publishV1(t.api, t.owner, superuser(), { ...testConfig(), draft_profiles: testDraftProfiles() });
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY display_order');
  founders = rows[0]?.id ?? 0;
  agencies = rows[1]?.id ?? 0;
});

async function get(path: string, cookie = t.owner) {
  const target = path.startsWith('/api/projects/') ? path : path.replace(/^\/api\//, `/api/projects/${t.slug}/`);
  const response = await t.api.request('GET', target, { cookie });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text), text };
}

async function list(query = ''): Promise<CompanyListView> {
  const answer = await get(`/api/companies${query}`);
  expect(answer.status, answer.text).toBe(200);
  return companyListViewSchema.parse(answer.body);
}

const recompute = async () => {
  const projectId = await ensureDefaultProjectId(t.writer);
  return t.writer.transaction((tx) => recomputeCompanies(tx, projectId, t.api.clock.now()));
};

const choice = (value: string): StoredFactValue => ({ value, source: 's1' });

describe('T17.19 GET /companies filtered and sorted by target profile and people_filter (#150)', () => {
  it('T17.19 covers all 5 slices, pending override, stale score, unscored exclusion, min=2, out-of-range page, best tie-break, live stargazers vs person_count, compare repo and people_filter', async () => {
    const compGh = await makeGithubRepo(t.writer, { fullName: 'other/rival', stargazerCount: 500 });
    const comp = await makeCompareRepo(t.writer, {
      projectId: t.projectId,
      fullName: 'other/rival',
      githubRepoId: compGh.id,
    });

    // Advance founders to v2 so v1 scores are stale and v2 scores are up to date.
    await makeTargetProfileVersion(t.writer, founders, {
      name: 'Founders v2',
      description: 'Founders and CTOs',
      focus: [{ fact_key: 'roles', option_key: 'founder' }],
    });

    const addDone = async (opts: {
      login: string;
      name?: string;
      domain: string;
      country?: string;
      starred: string;
      level?: 'high' | 'medium' | 'low' | 'unknown';
      version?: number;
      size?: string;
      starRival?: boolean;
    }) => {
      const person = await makePerson(t.writer, {
        login: opts.login,
        name: opts.name ?? opts.login,
        countryCode: opts.country ?? 'US',
        firstStarredAt: new Date(opts.starred),
      });
      const scores: StoredPayload['profile_scores'] = {};
      const versions: Record<string, number> = {};
      if (opts.level !== undefined) {
        scores[founders] = { level: opts.level, reason: `Reason for ${opts.login}` };
        versions[founders] = opts.version ?? 2;
      }
      await makeEnrichment(t.writer, {
        personId: person.id,
        payload: makePayload({
          employer: { name: opts.domain.split('.')[0] ?? opts.domain, domain: opts.domain, source: 's1' },
          facts: opts.size === undefined ? {} : { company_size: choice(opts.size) },
          profile_scores: scores,
        }),
        profileVersions: versions,
      });
      if (opts.starRival) {
        await makeStarredRead(t.writer, { personId: person.id, state: 'complete' });
        await makeAudienceStar(t.writer, { projectId: t.projectId, repoId: compGh.id, personId: person.id });
      }
      return person;
    };

    // Acme: 1 high v2 (FR, rival, 11-50), 1 medium v2 (US), 1 stale v1 high, 1 unscored done -> 4 live stargazers
    await addDone({
      login: 'acme_high',
      domain: 'acme.example',
      country: 'FR',
      starred: '2026-09-01T00:00:00Z',
      level: 'high',
      version: 2,
      size: '11-50',
      starRival: true,
    });
    await addDone({
      login: 'acme_med',
      domain: 'acme.example',
      country: 'US',
      starred: '2026-09-02T00:00:00Z',
      level: 'medium',
      version: 2,
      size: '11-50',
    });
    await addDone({
      login: 'acme_stale',
      domain: 'acme.example',
      country: 'US',
      starred: '2026-09-03T00:00:00Z',
      level: 'high',
      version: 1,
      size: '11-50',
    });
    await addDone({
      login: 'acme_unscored',
      domain: 'acme.example',
      country: 'US',
      starred: '2026-09-04T00:00:00Z',
      size: '11-50',
    });

    // Beta: 2 medium v2 with identical first_starred_at to verify person_id DESC tie-break on best, plus 1 pending with manual override high v2.
    await addDone({
      login: 'beta_m1',
      domain: 'beta.example',
      country: 'FR',
      starred: '2026-08-01T00:00:00Z',
      level: 'medium',
      version: 2,
      size: '51-200',
    });
    const betaM2 = await addDone({
      login: 'beta_m2',
      domain: 'beta.example',
      country: 'FR',
      starred: '2026-08-01T00:00:00Z',
      level: 'medium',
      version: 2,
      size: '51-200',
    });
    // Pending person with manual employer + manual profile override high v2 (included when no fact filter active)
    const pendingBeta = await makePerson(t.writer, {
      login: 'beta_pending_override',
      name: 'Pending Boss',
      countryCode: 'FR',
      firstStarredAt: new Date('2026-08-05T00:00:00Z'),
    });
    await setOverride(t.writer, {
      personId: pendingBeta.id,
      field: 'employer',
      entry: { value: { name: 'Beta', domain: 'beta.example' } },
      actor: owner,
    });
    await setOverride(t.writer, {
      personId: pendingBeta.id,
      field: `profiles.${founders}`,
      entry: { level: 'high', reason: null, profile_version: 2 },
      actor: owner,
    });

    // Gamma: only 1 stale score (medium v1) and 1 low v2
    await addDone({
      login: 'gamma_stale',
      domain: 'gamma.example',
      country: 'DE',
      starred: '2026-07-01T00:00:00Z',
      level: 'medium',
      version: 1,
      size: '1-10',
    });
    await addDone({
      login: 'gamma_low',
      domain: 'gamma.example',
      country: 'DE',
      starred: '2026-07-02T00:00:00Z',
      level: 'low',
      version: 2,
      size: '1-10',
    });

    await recompute();

    // Add a 5th live stargazer at Acme AFTER recompute so live stargazers (5) != stale c.person_count (4).
    const lateAcme = await makePerson(t.writer, {
      login: 'acme_late',
      countryCode: 'US',
      firstStarredAt: new Date('2026-10-01T00:00:00Z'),
    });
    await setOverride(t.writer, {
      personId: lateAcme.id,
      field: 'employer',
      entry: { value: { name: 'Acme', domain: 'acme.example' } },
      actor: owner,
    });

    // 1. Default slice (`high_medium`): fresh high + medium only.
    // Beta has high=1 (pending override), medium=2, matching=3; Acme has high=1, medium=1, matching=2.
    const hm = await list(`?profile=${founders}`);
    expect(hm.items.map((i) => i.key)).toEqual(['beta.example', 'acme.example']);
    expect(hm.items[0]?.profileCounts).toEqual({ high: 1, medium: 2, matching: 3 });
    expect(hm.items[0]?.best).toMatchObject({
      login: 'beta_pending_override',
      profile: { profileId: founders, level: 'high', stale: false },
    });
    expect(hm.items[1]?.profileCounts).toEqual({ high: 1, medium: 1, matching: 2 });
    // Live stargazers is 5 (not lagging c.person_count 4).
    expect(hm.items[1]?.stargazers).toBe(5);

    // 2. `high` slice: Beta (1 pending override) and Acme (1 done high), alphabetical tie-break on name.
    const high = await list(`?profile=${founders}&profile_slice=high`);
    expect(high.items.map((i) => i.key)).toEqual(['acme.example', 'beta.example']);
    expect(high.items[0]?.profileCounts).toEqual({ high: 1, medium: 0, matching: 1 });

    // 3. `medium` slice: Beta (2 medium, best tie-breaks to higher person_id betaM2) then Acme (1 medium).
    const med = await list(`?profile=${founders}&profile_slice=medium`);
    expect(med.items.map((i) => i.key)).toEqual(['beta.example', 'acme.example']);
    expect(med.items[0]?.profileCounts).toEqual({ high: 0, medium: 2, matching: 2 });
    expect(med.items[0]?.best).toMatchObject({
      personId: betaM2.id,
      login: 'beta_m2',
      profile: { profileId: founders, level: 'medium', stale: false },
    });

    // 4. `stale` slice: Acme (1 stale high) and Gamma (1 stale medium); high/medium up-to-date counts are 0, matching is 1, best.profile.stale is true.
    const stale = await list(`?profile=${founders}&profile_slice=stale`);
    expect(stale.items.map((i) => i.key)).toEqual(['acme.example', 'gamma.example']);
    expect(stale.items[0]?.profileCounts).toEqual({ high: 0, medium: 0, matching: 1 });
    expect(stale.items[0]?.best).toMatchObject({
      login: 'acme_stale',
      profile: { profileId: founders, level: 'high', stale: true },
    });
    expect(stale.items[1]?.best).toMatchObject({
      login: 'gamma_stale',
      profile: { profileId: founders, level: 'medium', stale: true },
    });

    // 5. `all` slice: every scored person (stale included), unscored (acme_unscored & acme_late) excluded from matching.
    const all = await list(`?profile=${founders}&profile_slice=all`);
    expect(all.items.map((i) => i.key)).toEqual(['beta.example', 'acme.example', 'gamma.example']);
    expect(all.items[1]?.profileCounts).toEqual({ high: 1, medium: 1, matching: 3 });
    expect(all.items[2]?.profileCounts).toEqual({ high: 0, medium: 0, matching: 2 });

    // 6. `min=2` filters on matching count within the slice; out-of-range page keeps total intact.
    const min2 = await list(`?profile=${founders}&profile_slice=medium&min=2`);
    expect(min2.items.map((i) => i.key)).toEqual(['beta.example']);
    expect(min2.total).toBe(1);
    const emptyPage = await list(`?profile=${founders}&profile_slice=all&page=5`);
    expect(emptyPage.items).toEqual([]);
    expect(emptyPage.total).toBe(3);

    // 7. Combine with compare repo + people_filter (countries, repos.mode, and person-level company fact enforcing done).
    const withPeopleFilter = await list(
      `?profile=${founders}&people_filter=${encodeURIComponent(
        JSON.stringify({ countries: ['FR'], facts: { company_size: { values: ['51-200'] } } }),
      )}`,
    );
    // Fact filter enforces done -> pendingBeta is excluded, leaving the 2 done FR medium employees at Beta!
    expect(withPeopleFilter.items.map((i) => i.key)).toEqual(['beta.example']);
    expect(withPeopleFilter.items[0]?.profileCounts).toEqual({ high: 0, medium: 2, matching: 2 });

    const withRival = await list(
      `?profile=${founders}&people_filter=${encodeURIComponent(
        JSON.stringify({ repos: { mode: 'any', ids: [comp.id] } }),
      )}`,
    );
    expect(withRival.items.map((i) => i.key)).toEqual(['acme.example']);
    expect(withRival.items[0]?.profileCounts).toEqual({ high: 1, medium: 0, matching: 1 });

    // 8. Historical GET /companies without profile stays backward-compatible (no profileCounts).
    const historical = await list('');
    expect(historical.items[0]?.profileCounts).toBeUndefined();
    expect(historical.items[0]?.best?.profile?.stale).toBeUndefined();
  });

  it('T17.19 rejects archived, missing and cross-project profile ids with identical 400 profile_not_active and masks E21', async () => {
    // Archive agencies in current project
    await superuser().query('UPDATE target_profiles SET archived_at = now() WHERE id = $1', [agencies]);

    // Create another project with its own active profile
    const other = await makeProject(t.writer, { slug: 'other-proj' });
    const otherProfile = await makeTargetProfile(t.writer, {
      projectId: other.id,
      name: 'Other Project Profile',
      focus: [{ fact_key: 'roles' }],
    });

    const archivedRes = await get(`/api/companies?profile=${agencies}`);
    const missingRes = await get('/api/companies?profile=999999');
    const crossRes = await get(`/api/companies?profile=${otherProfile.profile.id}`);
    for (const res of [archivedRes, missingRes, crossRes]) {
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'validation',
        details: { key: 'profile', check: 'profile_not_active' },
      });
    }
    expect(archivedRes.body).toEqual(missingRes.body);
    expect(missingRes.body).toEqual(crossRes.body);

    // E21 masking on profile name and person name
    const secretEmail = 'hidden.founder@secret.test';
    await makeTargetProfileVersion(t.writer, founders, { name: `Target ${secretEmail}` });
    const person = await makePerson(t.writer, {
      login: 'mask_emp',
      name: `Owner ${secretEmail}`,
      firstStarredAt: new Date('2026-09-01T00:00:00Z'),
    });
    await makePersonEmail(t.writer, { personId: person.id, emailNorm: secretEmail });
    await makeEnrichment(t.writer, {
      personId: person.id,
      payload: makePayload({
        employer: { name: `Corp ${secretEmail}`, domain: 'secret.test', source: 's1' },
        profile_scores: { [founders]: { level: 'high' } },
      }),
      profileVersions: { [founders]: 2 },
    });
    await removePersonEmail(t.writer, { personId: person.id, emailNorm: secretEmail, actor: owner });
    await recompute();

    const masked = await list(`?profile=${founders}`);
    expect(JSON.stringify(masked)).not.toContain(secretEmail);
    expect(masked.items[0]?.best?.profile?.name).toBe('Target [email removed]');
    expect(masked.items[0]?.best?.name).toBe('Owner [email removed]');
    expect(masked.items[0]?.name).toBe('Corp [email removed]');
  });
});
