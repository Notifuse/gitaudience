import { createDb } from '@gitaudience/db';
import {
  dashboardViewSchema,
  type Fact,
  profileCountsViewSchema,
  profileFocusIndex,
  profileReportViewSchema,
  type StoredFactValue,
} from '@gitaudience/shared';
import {
  makeEnrichment,
  makePayload,
  makePerson,
  makePersonEmail,
  makeProject,
  makeStar,
  makeTargetProfile,
  makeTargetProfileVersion,
  removePersonEmail,
  setOverride,
} from '@test/factories/index.js';
import { startFakeCheck } from '@test/fake-check/server.js';
import { logIn, startTestApi, TEST_NOW, TEST_ROOT_EMAIL, TestClock } from '@test/support/api.js';
import { publishV1, putDraft, testConfig } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { createTestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

/**
 * T18.28: `GET /api/projects/:slug/reports/profiles` and
 * `GET /api/projects/:slug/reports/profiles/:profileId` (#150).
 */

let t: EnrichmentTest;
let owner: number;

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
  await superuser().query('DELETE FROM target_profiles');
});

async function get(path: string, cookie = t.owner) {
  const response = await t.api.request('GET', path, { cookie });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text), text };
}

function fullFacts(): Fact[] {
  const base = testConfig().facts;
  return [
    ...base,
    {
      key: 'self_hosted',
      label: 'Self-hosted',
      description: 'Runs self-hosted tools',
      type: 'bool',
      scope: 'company',
    },
    {
      key: 'tools_used',
      label: 'Tools used',
      description: 'Tools mentioned publicly',
      type: 'list',
      scope: 'person',
    },
    {
      key: 'headline',
      label: 'Headline',
      description: 'Public bio summary',
      type: 'text',
      scope: 'person',
    },
  ];
}

const choice = (value: string): StoredFactValue => ({ value, source: 's1' });
const yesNo = (value: boolean): StoredFactValue => ({ value, source: 's1' });
const multi = (...keys: string[]): StoredFactValue => ({ values: keys.map((key) => ({ key, source: 's1' })) });
const listVal = (...values: string[]): StoredFactValue => ({
  values: values.map((value) => ({ value, source: 's1' })),
});

describe('T18.28 GET /reports/profiles and GET /reports/profiles/:profileId (#150)', () => {
  it('T18.28 golden set: 6 classes + overrides, 4 UTC quarters with empty quarter and UTC boundary, focus diagnostics (company old employer/no employer, company_facts_pending, removed option, multi/list dedup without raw list labels, zero base, 29/30 index)', async () => {
    // Anchor clock to 2026-11-20T12:00:00Z -> quarters: Q1 2026-01, Q2 2026-04, Q3 2026-07, Q4 2026-10.
    t.api.clock.set(new Date('2026-11-20T12:00:00.000Z'));

    // Publish v1 config including an option 'legacy_size' on company_size that we'll remove in v2.
    const v1Facts: Fact[] = fullFacts().map((fact) =>
      fact.key === 'company_size'
        ? { ...fact, options: [...(fact.options ?? []), { key: 'legacy_size', label: 'Legacy size' }] }
        : fact,
    );
    await publishV1(t.api, t.owner, superuser(), {
      ...testConfig(),
      facts: v1Facts,
      draft_profiles: [
        {
          name: 'ICP Builders',
          description: 'Founders & CTOs at self-hosted small teams',
          focus: [
            { fact_key: 'roles', option_key: 'founder' },
            { fact_key: 'roles', option_key: 'cto' },
            { fact_key: 'company_size', option_key: '11-50' },
            { fact_key: 'self_hosted' },
            { fact_key: 'tools_used' },
            { fact_key: 'headline' },
          ],
        },
      ],
    });
    const { rows: pRows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY id');
    const profileId = pRows[0]?.id ?? 0;

    // Publish v2 removing 'legacy_size' option (profile stays valid since '11-50' is still published)
    const rev = await putDraft(t.api, t.owner, { ...testConfig(), facts: fullFacts(), draft_profiles: [] });
    const pub2 = await t.api.request('POST', `/api/projects/${t.slug}/config/publish`, {
      cookie: t.owner,
      body: { draft_revision: rev },
    });
    expect(pub2.status).toBe(201);

    // Advance profile to v2 so v1 scores become stale.
    await makeTargetProfileVersion(t.writer, profileId, {
      name: 'ICP Builders',
      description: 'Founders & CTOs at self-hosted small teams',
      focus: [
        { fact_key: 'roles', option_key: 'founder' },
        { fact_key: 'roles', option_key: 'cto' },
        { fact_key: 'company_size', option_key: '11-50' },
        { fact_key: 'self_hosted' },
        { fact_key: 'tools_used' },
        { fact_key: 'headline' },
      ],
    });

    // Helper to create person + star at exact UTC timestamp
    const addStarred = async (login: string, starredAt: string) => {
      const at = new Date(starredAt);
      const person = await makePerson(t.writer, { login, firstStarredAt: at });
      await makeStar(t.writer, { projectId: t.projectId, personId: person.id, starredAt: at });
      return person;
    };

    // P1 (Q1 boundary: 2026-03-31T23:59:59Z): high v2, founder+cto (duplicate multi!), 11-50, self_hosted=true, tools_used=['SecretToolA', 'SecretToolB'] (duplicate list!), headline known
    const p1 = await addStarred('p1_high', '2026-03-31T23:59:59.000Z');
    await makeEnrichment(t.writer, {
      personId: p1.id,
      payload: makePayload({
        employer: { name: 'Alpha', domain: 'alpha.example', source: 's1' },
        facts: {
          roles: multi('founder', 'cto'),
          company_size: choice('11-50'),
          self_hosted: yesNo(true),
          tools_used: listVal('SecretToolA', 'SecretToolB'),
          headline: choice('Building infra'),
        },
        profile_scores: { [profileId]: { level: 'high', reason: 'Exact fit' } },
      }),
      profileVersions: { [profileId]: 2 },
    });

    // P2 (Q2 start boundary: 2026-04-01T00:00:00Z): medium v2 via manual OVERRIDE, has removed option 'legacy_size' on company_size
    // -> removed option counts in coverage.known, NEVER satisfies explicit targetOption '11-50'!
    const p2 = await addStarred('p2_med_override', '2026-04-01T00:00:00.000Z');
    await makeEnrichment(t.writer, {
      personId: p2.id,
      payload: makePayload({
        employer: { name: 'Beta', domain: 'beta.example', source: 's1' },
        facts: {
          roles: multi('founder'),
          company_size: choice('legacy_size'),
          self_hosted: yesNo(false),
        },
        profile_scores: { [profileId]: { level: 'low' } },
      }),
      profileVersions: { [profileId]: 2 },
    });
    await setOverride(t.writer, {
      personId: p2.id,
      field: `profiles.${profileId}`,
      entry: { level: 'medium', reason: null, profile_version: 2 },
      actor: owner,
    });

    // P3 (Q2): low v2, changes employer via override -> company_facts_pending = true; old employer values on company_size/self_hosted
    // count as searched + unknown (never known, never matched), while person fact 'roles' is NOT disqualified!
    const p3 = await addStarred('p3_old_emp', '2026-05-15T10:00:00.000Z');
    await makeEnrichment(t.writer, {
      personId: p3.id,
      payload: makePayload({
        employer: { name: 'OldCorp', domain: 'old.example', source: 's1' },
        facts: {
          roles: multi('cto'),
          company_size: choice('11-50'),
          self_hosted: yesNo(true),
        },
        profile_scores: { [profileId]: { level: 'low' } },
      }),
      profileVersions: { [profileId]: 2 },
    });
    await setOverride(t.writer, {
      personId: p3.id,
      field: 'employer',
      entry: { value: { name: 'NewCorp', domain: 'new.example' } },
      actor: owner,
    });

    // P4 (Q4, note Q3 is intentionally EMPTY!): unknown v2, NO employer (company fact rows have employer_key = null -> searched + unknown)
    const p4 = await addStarred('p4_no_emp', '2026-10-10T00:00:00.000Z');
    await makeEnrichment(t.writer, {
      personId: p4.id,
      payload: makePayload({
        employer: 'unknown',
        facts: {
          roles: multi('developer'),
          company_size: choice('11-50'),
          self_hosted: yesNo(true),
        },
        profile_scores: { [profileId]: { level: 'unknown' } },
      }),
      profileVersions: { [profileId]: 2 },
    });

    // P5 (Q4): STALE score (high at v1) + manual override (stale override counts in counts.overrides!)
    // Also falls in `rest` (not `target`) of focusDiagnostics comparison.
    const p5 = await addStarred('p5_stale_override', '2026-10-20T00:00:00.000Z');
    await makeEnrichment(t.writer, {
      personId: p5.id,
      payload: makePayload({
        employer: { name: 'Gamma', domain: 'gamma.example', source: 's1' },
        facts: { roles: multi('founder'), company_size: choice('11-50') },
        profile_scores: { [profileId]: { level: 'medium' } },
      }),
      profileVersions: { [profileId]: 1 },
    });
    await setOverride(t.writer, {
      personId: p5.id,
      field: `profiles.${profileId}`,
      entry: { level: 'high', reason: null, profile_version: 1 },
      actor: owner,
    });

    // P6 (Q4): unscored pending person in audience (audience = 6, enriched = 5)
    await addStarred('p6_pending', '2026-11-01T00:00:00.000Z');

    // 1. GET /reports/profiles (sidebar counts)
    const navRes = await get(`/api/projects/${t.slug}/reports/profiles`);
    expect(navRes.status, navRes.text).toBe(200);
    const nav = profileCountsViewSchema.parse(navRes.body);
    expect(nav.base).toBe(6);
    expect(nav.profiles).toEqual([
      {
        profileId,
        name: 'ICP Builders',
        high: 1,
        medium: 1,
        low: 1,
        unknown: 1,
        stale: 1,
        unscored: 1,
      },
    ]);

    // 2. GET /reports/profiles/:profileId
    const detailRes = await get(`/api/projects/${t.slug}/reports/profiles/${profileId}`);
    expect(detailRes.status, detailRes.text).toBe(200);
    const detail = profileReportViewSchema.parse(detailRes.body);

    // 6 classes sum to audience (6); overrides (2: p2 fresh override + p5 stale override) overlap without adding to sum.
    expect(detail.counts).toMatchObject({
      audience: 6,
      enriched: 5,
      high: 1,
      medium: 1,
      low: 1,
      unknown: 1,
      stale: 1,
      unscored: 1,
      overrides: 2,
    });
    expect(
      detail.counts.high +
        detail.counts.medium +
        detail.counts.low +
        detail.counts.unknown +
        detail.counts.stale +
        detail.counts.unscored,
    ).toBe(detail.counts.audience);

    // 4 UTC quarters: Q1 (p1), Q2 (p2, p3), Q3 (empty = 0), Q4 (p4, p5; p6 is pending so excluded from enriched)
    expect(detail.trend).toEqual([
      { start: '2026-01-01T00:00:00.000Z', enriched: 1, high: 1, medium: 0, low: 0, unknown: 0, stale: 0 },
      { start: '2026-04-01T00:00:00.000Z', enriched: 2, high: 0, medium: 1, low: 1, unknown: 0, stale: 0 },
      { start: '2026-07-01T00:00:00.000Z', enriched: 0, high: 0, medium: 0, low: 0, unknown: 0, stale: 0 },
      { start: '2026-10-01T00:00:00.000Z', enriched: 2, high: 0, medium: 0, low: 0, unknown: 1, stale: 1 },
    ]);

    // Focus diagnostics: targetBase = 2 (p1, p2), restBase = 3 (p3, p4, p5 stale).
    const diagByKey = new Map(detail.focusDiagnostics.map((d) => [d.factKey, d]));

    // roles (multi, person): all 5 done searched & known; targetMatched = 2 (p1 counted ONCE despite founder+cto, p2), restMatched = 2 (p3 not disqualified by company_facts_pending, p5 stale)
    expect(diagByKey.get('roles')).toMatchObject({
      coverage: { enriched: 5, known: 5, unknown: 0, notSearched: 0 },
      comparison: { targetMatched: 2, targetBase: 2, restMatched: 2, restBase: 3 },
    });

    // company_size (choice, company, targetOptions=['11-50']):
    // searched=5; known=3 (p1 '11-50', p2 removed 'legacy_size', p5 '11-50'); unknown=2 (p3 old employer, p4 no employer)
    // targetMatched=1 (p1 only — p2's removed option 'legacy_size' does NOT match explicit '11-50'!), restMatched=1 (p5 only)
    expect(diagByKey.get('company_size')).toMatchObject({
      coverage: { enriched: 5, known: 3, unknown: 2, notSearched: 0 },
      comparison: { targetMatched: 1, targetBase: 2, restMatched: 1, restBase: 3 },
    });

    // self_hosted (bool, company): searched=4 (p1, p2, p3, p4), known=2 (p1 true, p2 false), unknown=2 (p3 old emp, p4 no emp), notSearched=1 (p5)
    // targetMatched=1 (p1 true), restMatched=0
    expect(diagByKey.get('self_hosted')).toMatchObject({
      coverage: { enriched: 5, known: 2, unknown: 2, notSearched: 1 },
      comparison: { targetMatched: 1, targetBase: 2, restMatched: 0, restBase: 3 },
    });

    // tools_used (list, person): p1 counted ONCE despite 2 list values; raw list values NEVER exposed in JSON!
    expect(diagByKey.get('tools_used')).toMatchObject({
      coverage: { enriched: 5, known: 1, unknown: 0, notSearched: 4 },
      comparison: { targetMatched: 1, targetBase: 2, restMatched: 0, restBase: 3 },
    });
    expect(detailRes.text).not.toContain('SecretToolA');
    expect(detailRes.text).not.toContain('SecretToolB');

    // headline (text, person): p1 known
    expect(diagByKey.get('headline')).toMatchObject({
      coverage: { enriched: 5, known: 1, unknown: 0, notSearched: 4 },
      comparison: { targetMatched: 1, targetBase: 2, restMatched: 0, restBase: 3 },
    });

    // 29/30 index boundary verified with BigInt helper
    expect(profileFocusIndex({ targetMatched: 29, targetBase: 50, restMatched: 30, restBase: 100 })).toBeNull();
    expect(profileFocusIndex({ targetMatched: 30, targetBase: 50, restMatched: 29, restBase: 100 })).toBeNull();
    expect(profileFocusIndex({ targetMatched: 30, targetBase: 50, restMatched: 30, restBase: 100 })).toEqual({
      tenths: 20,
      ratio: 2,
      highlighted: true,
    });
  });

  it('T18.28 enforces E21 server masking (including %40), uniform 404 (archived/missing/other project), int32 validation, and 403 project_limit_exceeded', async () => {
    const email = 'vip.masked@private.test';
    const pctEmail = 'vip.masked%40private.test';

    await publishV1(t.api, t.owner, superuser(), {
      ...testConfig(),
      facts: testConfig().facts.map((f) =>
        f.key === 'roles'
          ? {
              ...f,
              label: `Roles ${email}`,
              options: (f.options ?? []).map((o) =>
                o.key === 'founder' ? { ...o, label: `Founder (${pctEmail})` } : o,
              ),
            }
          : f,
      ),
      draft_profiles: [
        {
          name: `Profile ${email}`,
          description: `Contact ${pctEmail} in prompt`,
          focus: [{ fact_key: 'roles', option_key: 'founder' }],
        },
        {
          name: 'To Archive',
          description: 'Archived soon',
          focus: [{ fact_key: 'roles', option_key: 'cto' }],
        },
      ],
    });
    const { rows: pRows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY id');
    const activeId = pRows[0]?.id ?? 0;
    const archivedId = pRows[1]?.id ?? 0;
    await superuser().query('UPDATE target_profiles SET archived_at = now() WHERE id = $1', [archivedId]);

    const person = await makePerson(t.writer, { login: 'removed_holder' });
    await makePersonEmail(t.writer, { personId: person.id, emailNorm: email });
    await removePersonEmail(t.writer, { personId: person.id, emailNorm: email, actor: owner });

    // Server-side E21 masking on sidebar JSON, detail JSON, and dashboard.profiles
    const navRes = await get(`/api/projects/${t.slug}/reports/profiles`);
    expect(navRes.status).toBe(200);
    expect(navRes.text).not.toContain(email);
    expect(profileCountsViewSchema.parse(navRes.body).profiles[0]?.name).toBe('Profile [email removed]');

    const dashRes = await get(`/api/projects/${t.slug}/reports/dashboard`);
    expect(dashRes.status).toBe(200);
    expect(dashboardViewSchema.parse(dashRes.body).profiles.profiles[0]?.name).toBe('Profile [email removed]');

    const detailRes = await get(`/api/projects/${t.slug}/reports/profiles/${activeId}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.text).not.toContain(email);
    expect(detailRes.text).not.toContain(pctEmail);
    const detail = profileReportViewSchema.parse(detailRes.body);
    expect(detail.profile.name).toBe('Profile [email removed]');
    expect(detail.profile.description).toBe('Contact [email removed] in prompt');
    expect(detail.profile.focusDisplay[0]?.factLabel).toBe('Roles [email removed]');
    expect(detail.profile.focusDisplay[0]?.optionLabel).toBe('Founder ([email removed])');
    expect(detail.focusDiagnostics[0]?.label).toBe('Roles [email removed]');
    expect(detail.focusDiagnostics[0]?.targetOptions[0]?.label).toBe('Founder ([email removed])');

    // Invalid :profileId -> 400 validation
    for (const bad of ['0', '-1', '01', '1.5', '2147483648', 'abc']) {
      const badRes = await get(`/api/projects/${t.slug}/reports/profiles/${bad}`);
      expect(badRes.status, bad).toBe(400);
      expect(z.object({ code: z.string() }).parse(badRes.body).code).toBe('validation');
    }

    // Identical 404 not_found for archived, nonexistent, and cross-project profile
    const other = await makeProject(t.writer, { slug: 'other-proj-rep' });
    const otherProfile = await makeTargetProfile(t.writer, {
      projectId: other.id,
      name: 'Other',
      focus: [{ fact_key: 'roles' }],
    });
    const archivedRes = await get(`/api/projects/${t.slug}/reports/profiles/${archivedId}`);
    const missingRes = await get(`/api/projects/${t.slug}/reports/profiles/999999`);
    const crossRes = await get(`/api/projects/${t.slug}/reports/profiles/${otherProfile.profile.id}`);
    expect(archivedRes.status).toBe(404);
    expect(missingRes.status).toBe(404);
    expect(crossRes.status).toBe(404);
    expect(archivedRes.body).toEqual(missingRes.body);
    expect(missingRes.body).toEqual(crossRes.body);

    // Order of refusals: 403 project_limit_exceeded on blocked free project
    const limitDb = await createTestDatabase();
    const clock = new TestClock(TEST_NOW);
    const fakeCheck = await startFakeCheck({ now: () => clock.now() });
    const limitedApi = await startTestApi(limitDb, { clock, checkEndpoint: fakeCheck.endpoint });
    try {
      const cookie = await logIn(limitedApi, TEST_ROOT_EMAIL);
      const su = limitDb.pool('superuser');
      await su.query('INSERT INTO instance_settings (id) VALUES (true) ON CONFLICT DO NOTHING');
      const limProj = await makeProject(createDb(limitDb.pool('worker')), { slug: 'lim-proj' });
      const pid = limProj.id;
      await su.query(
        `INSERT INTO people (project_id, github_id, login, first_starred_at, queue_at, enrich_state, pending_reason, enrichment_counted)
         SELECT $1, 500000 + g, 'u' || g, now(), now(), 'done', NULL, true FROM generate_series(1, 501) AS g`,
        [pid],
      );
      const navBlocked = await limitedApi.request('GET', '/api/projects/lim-proj/reports/profiles', { cookie });
      expect(navBlocked.status).toBe(403);
      expect(z.object({ code: z.string() }).parse(await navBlocked.json()).code).toBe('project_limit_exceeded');

      const detailBlocked = await limitedApi.request('GET', '/api/projects/lim-proj/reports/profiles/1', { cookie });
      expect(detailBlocked.status).toBe(403);
      expect(z.object({ code: z.string() }).parse(await detailBlocked.json()).code).toBe('project_limit_exceeded');
    } finally {
      await limitedApi.close();
      await fakeCheck.close();
      await limitDb.drop();
    }
  });

  it('T18.28 groups quarterly trend by first_starred_at rather than active re-star timestamp', async () => {
    // Anchor clock to 2026-11-20T12:00:00Z -> 4 UTC quarters: Q1..Q4 2026.
    t.api.clock.set(new Date('2026-11-20T12:00:00.000Z'));

    await publishV1(t.api, t.owner, superuser(), {
      ...testConfig(),
      facts: fullFacts(),
      draft_profiles: [
        {
          name: 'Builders',
          description: 'Founders & CTOs',
          focus: [{ fact_key: 'roles', option_key: 'founder' }],
        },
      ],
    });
    const { rows: pRows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY id');
    const profileId = pRows[0]?.id ?? 0;

    // 1. First starred in Q1 (March), unstarred in June, re-starred in Q4 (October) -> MUST count in Q1, not Q4.
    const restarQ1 = await makePerson(t.writer, {
      login: 'restar_q1',
      firstStarredAt: new Date('2026-03-10T10:00:00.000Z'),
    });
    await makeStar(t.writer, {
      projectId: t.projectId,
      personId: restarQ1.id,
      starredAt: new Date('2026-10-15T10:00:00.000Z'),
    });
    await makeEnrichment(t.writer, {
      personId: restarQ1.id,
      payload: makePayload({
        facts: { roles: multi('founder') },
        profile_scores: { [profileId]: { level: 'high' } },
      }),
      profileVersions: { [profileId]: 1 },
    });

    // 2. First starred BEFORE the 4-quarter window (Nov 2025), re-starred in Q4 2026 -> in audience counts, NOT in 4-quarter trend.
    const restarOld = await makePerson(t.writer, {
      login: 'restar_prewindow',
      firstStarredAt: new Date('2025-11-01T10:00:00.000Z'),
    });
    await makeStar(t.writer, {
      projectId: t.projectId,
      personId: restarOld.id,
      starredAt: new Date('2026-10-20T10:00:00.000Z'),
    });
    await makeEnrichment(t.writer, {
      personId: restarOld.id,
      payload: makePayload({
        facts: { roles: multi('founder') },
        profile_scores: { [profileId]: { level: 'medium' } },
      }),
      profileVersions: { [profileId]: 1 },
    });

    // 3. First starred in Q3, then unstarred (inAudience = false) -> excluded from current audience & trend.
    const unstarredQ3 = await makePerson(t.writer, {
      login: 'unstarred_q3',
      firstStarredAt: new Date('2026-07-15T10:00:00.000Z'),
      inAudience: false,
    });
    await makeStar(t.writer, {
      projectId: t.projectId,
      personId: unstarredQ3.id,
      starredAt: new Date('2026-07-15T10:00:00.000Z'),
      removedAt: new Date('2026-08-01T00:00:00.000Z'),
    });
    await makeEnrichment(t.writer, {
      personId: unstarredQ3.id,
      payload: makePayload({
        facts: { roles: multi('founder') },
        profile_scores: { [profileId]: { level: 'high' } },
      }),
      profileVersions: { [profileId]: 1 },
    });

    const res = await get(`/api/projects/${t.slug}/reports/profiles/${profileId}`);
    expect(res.status, res.text).toBe(200);
    const detail = profileReportViewSchema.parse(res.body);

    expect(detail.counts).toMatchObject({ audience: 2, enriched: 2, high: 1, medium: 1 });
    expect(detail.trend).toEqual([
      { start: '2026-01-01T00:00:00.000Z', enriched: 1, high: 1, medium: 0, low: 0, unknown: 0, stale: 0 },
      { start: '2026-04-01T00:00:00.000Z', enriched: 0, high: 0, medium: 0, low: 0, unknown: 0, stale: 0 },
      { start: '2026-07-01T00:00:00.000Z', enriched: 0, high: 0, medium: 0, low: 0, unknown: 0, stale: 0 },
      { start: '2026-10-01T00:00:00.000Z', enriched: 0, high: 0, medium: 0, low: 0, unknown: 0, stale: 0 },
    ]);
  });
});
