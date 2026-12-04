import { Writable } from 'node:stream';
import { createDb } from '@gitaudience/db';
import { type Config, exportQuerySchema, type StoredFactValue, type StoredPayload } from '@gitaudience/shared';
import {
  excludePerson,
  makeAudienceStar,
  makeCompareRepo,
  makeEnrichment,
  makeGithubRepo,
  makePayload,
  makePerson,
  makePersonEmail,
  makeProject,
  makeStar,
  makeStarredRead,
  type PersonRow,
  removePersonEmail,
} from '@test/factories/index.js';
import { startFakeCheck } from '@test/fake-check/server.js';
import { logIn, startTestApi, TEST_NOW, TEST_PUBLIC_URL, TEST_ROOT_EMAIL, TestClock } from '@test/support/api.js';
import { publishV1, putDraft, testConfig, testDraftProfiles } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { createTestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapApi } from '../entrypoints/api.js';
import { ExportService } from './export.service.js';

/**
 * The CSV export (fiche 19, model §7, #87, #106, #107, #109): the emails,
 * a person deleted, a client that stops reading, the language of the
 * member, the fictitious data.
 */

const FR_EMAIL = 'french@example.test';
const NULL_EMAIL = 'browser@example.test';
const EN_EMAIL = 'english@example.test';

let t: EnrichmentTest;
let owner: number;
const cookies: Record<string, string> = {};

const superuser = () => t.db.pool('superuser');
const now = () => t.api.clock.now();

beforeAll(async () => {
  t = await startEnrichmentTest();
  for (const [email, locale] of [
    [FR_EMAIL, 'fr'],
    [NULL_EMAIL, null],
    [EN_EMAIL, 'en'],
  ] as const) {
    await superuser().query(`INSERT INTO members (email, role, locale) VALUES ($1, 'member', $2)`, [email, locale]);
    cookies[email] = await logIn(t.api, email);
  }
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [
    TEST_ROOT_EMAIL,
  ]);
  owner = rows[0]?.id ?? 0;
});
afterAll(async () => t.close());
beforeEach(async () => {
  await t.reset({ publish: false });
  await superuser().query('UPDATE instance_settings SET fixture = NULL');
});

/** RFC 4180: the rows of a CSV (quoted cells, doubled quotes, CRLF). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
    } else cell += char;
  }
  return rows;
}

async function exported(query = '', cookie = t.owner, headers: Record<string, string> = {}) {
  const response = await t.api.request('GET', `/api/projects/${t.slug}/export.csv${query}`, { cookie, headers });
  const bytes = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, bytes, text: bytes.toString('utf8') };
}

function table(text: string): { header: string[]; rows: Record<string, string>[] } {
  expect(text.startsWith('﻿')).toBe(true);
  const [header = [], ...rows] = parseCsv(text.slice(1));
  return {
    header,
    rows: rows.map((cells) => Object.fromEntries(header.map((name, index) => [name, cells[index] ?? '']))),
  };
}

async function enriched(
  person: PersonRow,
  facts: Record<string, StoredFactValue>,
  scores: StoredPayload['profile_scores'] = {},
  versions: Record<string, number> = {},
) {
  await makeEnrichment(
    t.writer,
    { personId: person.id, payload: makePayload({ facts, profile_scores: scores }), profileVersions: versions },
    { now: now() },
  );
}

describe('the answer of GET /api/projects/:slug/export.csv (fiche 19)', () => {
  it('its headers, the BOM, CRLF, 19 fixed columns then the facts and the profiles; no URL github.com of a person once fixture is set', async () => {
    await publishV1(t.api, t.owner, superuser());
    const compareCatalog = await makeGithubRepo(t.writer, { fullName: 'other/alt' });
    await makeCompareRepo(t.writer, {
      projectId: t.projectId,
      fullName: 'other/alt',
      githubRepoId: compareCatalog.id,
    });
    const p = await makePerson(
      t.writer,
      { projectId: t.projectId, login: 'ada', name: '=HYPERLINK("x")' },
      { now: now() },
    );
    await makeStar(t.writer, { projectId: t.projectId, personId: p.id });
    await makeStarredRead(t.writer, { personId: p.id, state: 'complete' });
    await makeAudienceStar(t.writer, { projectId: t.projectId, personId: p.id, repoId: compareCatalog.id });
    const got = await exported();
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(got.headers.get('content-disposition')).toBe(`attachment; filename="gitaudience-${t.slug}-stargazers.csv"`);
    expect(got.headers.get('cache-control')).toBe('no-store');
    expect(got.text).toMatch(/\r\n$/);
    const { header, rows } = table(got.text);
    expect(header.slice(0, 19)).toEqual([
      'GitHub ID',
      'Login',
      'Name',
      'GitHub profile',
      'GitHub company',
      'Location',
      'Country',
      'Bio',
      'Website',
      'Twitter',
      'Followers',
      'Public repositories',
      'First star',
      'Compare repositories',
      'Enrichment state',
      'Employer',
      'Last compare star',
      'Labels',
      'Suspect',
    ]);
    expect(header).toContain('Company: Company size');
    expect(header.filter((name) => name.startsWith('Profile: '))).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      Login: 'ada',
      Name: `'=HYPERLINK("x")`,
      'GitHub profile': 'https://github.com/ada',
      'Compare repositories': 'other/alt',
      'Enrichment state': 'pending',
      Suspect: 'false',
      Seniority: 'not_searched',
    });
    await superuser().query(
      `UPDATE instance_settings SET fixture = '{"scenario":"dev","seed":1,"now":"2026-11-17T00:00:00.000Z","stage":"full","generator_version":25}'`,
    );
    const fictitious = await exported();
    expect(fictitious.text).not.toContain('github.com');
    expect(table(fictitious.text).rows[0]?.['GitHub profile']).toBe('');
  });

  it('refuses an invalid filter or sort before the first byte (400 validation)', async () => {
    await publishV1(t.api, t.owner, superuser());
    const filter = encodeURIComponent(JSON.stringify({ facts: { nope: { unknown: true } } }));
    expect((await exported(`?filter=${filter}`)).status).toBe(400);
    expect((await exported('?sort=profile:999')).status).toBe(400);
    expect(exportQuerySchema.parse({ lang: 'fr' })).toEqual({ sort: { kind: 'first_star' }, emails: 'false' });
  });
});

describe('T19.3 the export with the emails', () => {
  it('T19.3 a member exports the column Emails: the addresses not removed, GitHub first then by first_seen_at, separated by "; "', async () => {
    await publishV1(t.api, t.owner, superuser());
    const p = await makePerson(t.writer, { login: 'mia', bio: 'Write to gone@crawl.example.' }, { now: now() });
    const seen = (minutes: number) => new Date(now().getTime() - minutes * 60_000);
    await makePersonEmail(t.writer, {
      personId: p.id,
      emailNorm: 'z@crawl.example',
      fromGithub: false,
      crawlSourceUrl: 'https://crawl.example',
      firstSeenAt: seen(300),
    });
    await makePersonEmail(t.writer, { personId: p.id, emailNorm: 'mia@github.example', firstSeenAt: seen(100) });
    await makePersonEmail(t.writer, {
      personId: p.id,
      emailNorm: 'gone@crawl.example',
      fromGithub: false,
      crawlSourceUrl: 'https://crawl.example',
      firstSeenAt: seen(400),
    });
    await removePersonEmail(t.writer, { personId: p.id, emailNorm: 'gone@crawl.example', actor: owner });
    const withEmails = await exported('?emails=true', cookies[EN_EMAIL]);
    expect(withEmails.status).toBe(200);
    const { header, rows } = table(withEmails.text);
    expect(header.slice(3, 5)).toEqual(['GitHub profile', 'Emails']);
    expect(rows[0]?.Emails).toBe('mia@github.example; z@crawl.example');
    // The address removed (E21) appears nowhere in the file.
    expect(withEmails.text).not.toContain('gone@crawl.example');
    const without = table((await exported('', cookies[EN_EMAIL])).text);
    expect(without.header).not.toContain('Emails');
  });
});

describe('E21 in the header of the export (review of step 8)', () => {
  it('a name of a profile that holds an address removed by an owner gives a header without it', async () => {
    const config = testConfig();
    const [first, second] = testDraftProfiles();
    if (first === undefined || second === undefined) throw new Error('two profiles');
    await publishV1(t.api, t.owner, superuser(), {
      ...config,
      draft_profiles: [{ ...first, name: 'Friends of Lena@Acme.example' }, second],
    });
    const lena = await makePerson(t.writer, { login: 'lena' }, { now: now() });
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: 'lena@acme.example' });
    await removePersonEmail(t.writer, { personId: lena.id, emailNorm: 'lena@acme.example', actor: owner });
    const got = await exported();
    expect(table(got.text).header).toContain('Profile: Friends of [email removed]');
    expect(got.text.toLowerCase()).not.toContain('lena@acme.example');
  });
});

describe('the unique headers after the mask (review of step 8)', () => {
  it('two names of profiles made equal by the mask of removed addresses get distinct headers', async () => {
    const config = testConfig();
    const [first, second] = testDraftProfiles();
    if (first === undefined || second === undefined) throw new Error('two profiles');
    await publishV1(t.api, t.owner, superuser(), {
      ...config,
      draft_profiles: [
        { ...first, name: 'Friends of a@x.example' },
        { ...second, name: 'Friends of b@x.example' },
      ],
    });
    const person = await makePerson(t.writer, { login: 'ab' }, { now: now() });
    for (const email of ['a@x.example', 'b@x.example']) {
      await makePersonEmail(t.writer, { personId: person.id, emailNorm: email });
      await removePersonEmail(t.writer, { personId: person.id, emailNorm: email, actor: owner });
    }
    const { header } = table((await exported()).text);
    const profiles = header.filter((name) => name.startsWith('Profile: '));
    expect(profiles).toEqual(['Profile: Friends of [email removed]', 'Profile: Friends of [email removed] (2)']);
    expect(new Set(header).size).toBe(header.length);
  });
});

describe('T19.6 a person deleted', () => {
  it('T19.6 is no longer in the export from the validation of its deletion', async () => {
    await publishV1(t.api, t.owner, superuser());
    await makePerson(t.writer, { login: 'kept' }, { now: now() });
    const gone = await makePerson(t.writer, { login: 'gone' }, { now: now() });
    expect(table((await exported()).text).rows.map((row) => row.Login)).toEqual(['gone', 'kept']);
    await excludePerson(t.writer, gone.id, { now: now() });
    expect(table((await exported()).text).rows.map((row) => row.Login)).toEqual(['kept']);
  });
});

/**
 * A client that reads the first `readFirst` writes (the header, then the
 * first batch of data), then stops reading: each later write is held until
 * the test lets it go.
 */
class HeldClient extends Writable {
  readonly chunks: string[] = [];
  private held: Array<() => void> = [];
  private holding = true;

  constructor(private readonly readFirst: number) {
    super({ highWaterMark: 1, decodeStrings: false });
  }

  override _write(chunk: string | Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    this.chunks.push(chunk.toString());
    if (this.holding && this.chunks.length > this.readFirst) this.held.push(() => done());
    else done();
  }

  get waiting(): boolean {
    return this.held.length > 0;
  }

  release(): void {
    this.holding = false;
    for (const done of this.held.splice(0)) done();
  }
}

describe('T19.8 a client that stops reading in the middle of an export', () => {
  it('T19.8 no session of the api stays in an open transaction; the client reads again and the export ends without a line twice or missing', async () => {
    await publishV1(t.api, t.owner, superuser());
    for (let n = 0; n < 40; n += 1) await makePerson(t.writer, { login: `p${n}` }, { now: now() });
    const service = t.api.app.get(ExportService);
    const prepared = await service.prepare(exportQuerySchema.parse({}));
    // The header, then the first batch of 7 lines read; the client stops before the second batch.
    const client = new HeldClient(2);
    const done = service.stream(prepared, client, 7);
    for (let tries = 0; !client.waiting && tries < 200; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.waiting).toBe(true);
    // Give the service the time to go on if it did not wait for the client.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { rows } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND usename = 'gitaudience' AND xact_start IS NOT NULL
         AND pid <> pg_backend_pid()`,
    );
    expect(rows[0]?.n).toBe(0);
    // Stopped after a first batch of data read, on the second (held): the header and two batches at most written.
    const written = parseCsv(client.chunks.join('').slice(1)).length;
    expect(written).toBeGreaterThanOrEqual(1 + 7);
    expect(written).toBeLessThanOrEqual(1 + 14);
    client.release();
    await done;
    const logins = table(client.chunks.join('')).rows.map((row) => row.Login);
    expect(logins).toHaveLength(40);
    expect(new Set(logins).size).toBe(40);
  });
});

describe('T19.13 the export does not depend on the language (#87)', () => {
  it('T19.13 a member fr (Accept-Language fr, lang=fr), a member with no locale (Accept-Language fr) and a member en get the same bytes', async () => {
    const config: Config = testConfig();
    await publishV1(t.api, t.owner, superuser(), { ...config, draft_profiles: testDraftProfiles() });
    const { rows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY display_order');
    const profile = rows[0]?.id ?? 0;
    const p = await makePerson(t.writer, { login: 'ada' }, { now: now() });
    await enriched(
      p,
      {
        roles: {
          values: [
            { key: 'student', source: 's1' },
            { key: 'cto', source: 's1' },
          ],
        },
        company_size: { value: '11-50', source: 's1' },
      },
      { [profile]: { level: 'high' } },
      { [profile]: 1 },
    );
    // The option student removed: « (removed) ».
    const draftRevision = await putDraft(t.api, t.owner, {
      ...config,
      facts: config.facts.map((fact) =>
        fact.key === 'roles'
          ? { ...fact, options: (fact.options ?? []).filter((option) => option.key !== 'student') }
          : fact,
      ),
      draft_profiles: [],
    });
    const published = await t.api.request('POST', `/api/projects/${t.slug}/config/publish`, {
      cookie: t.owner,
      body: { draft_revision: draftRevision },
    });
    expect(published.status).toBe(201);
    const fr = await exported('?emails=true&lang=fr', cookies[FR_EMAIL], { 'Accept-Language': 'fr' });
    const browser = await exported('?emails=true', cookies[NULL_EMAIL], { 'Accept-Language': 'fr-FR,fr;q=0.9' });
    const en = await exported('?emails=true', cookies[EN_EMAIL]);
    expect(fr.status).toBe(200);
    expect(fr.bytes.equals(en.bytes)).toBe(true);
    expect(browser.bytes.equals(en.bytes)).toBe(true);
    const { header, rows: lines } = table(en.text);
    expect(header).toContain('Company: Company size');
    expect(header.some((name) => name.startsWith('Profile: '))).toBe(true);
    expect(lines[0]?.Roles).toBe('Student (removed); CTO / tech lead');
    expect(lines[0]?.['Company: Company size']).toBe('11–50');
  });
});

describe('T19.21 CSV export free-tier limit and live check (fiche 19, fiche 25)', () => {
  it('T19.21 free/unknown exports only done capped to 500 across scored+byStar, refuses >500 with 403, and unlimited/DEMO_MODE exports uncapped without check calls', async () => {
    const db = await createTestDatabase();
    const clock = new TestClock(TEST_NOW);
    const fakeCheck = await startFakeCheck({ now: () => clock.now() });
    const api = await startTestApi(db, { clock, checkEndpoint: fakeCheck.endpoint, env: { LOG_LEVEL: 'error' } });
    try {
      const ownerCookie = await logIn(api, TEST_ROOT_EMAIL);
      const sql = db.pool('superuser');
      await sql.query('INSERT INTO instance_settings (id) VALUES (true) ON CONFLICT DO NOTHING');
      fakeCheck.setRepo('acme/exp', { repoId: 88_101, ownerId: 88_001, stargazerCount: 520, status: 'free' });
      const project = await makeProject(createDb(db.pool('worker')), {
        slug: 'exp',
        repoFullName: 'acme/exp',
        repoGithubId: 88_101,
        repoOwnerGithubId: 88_001,
        onboardingStep: 9,
        mcpServerName: 'gitaudience-exp',
      });
      await publishV1(api, ownerCookie, sql, { ...testConfig(), draft_profiles: testDraftProfiles() }, true, 'exp');
      const { rows: profRows } = await sql.query<{ id: number }>(
        `SELECT id FROM target_profiles WHERE project_id = $1 ORDER BY display_order LIMIT 1`,
        [project.id],
      );
      const profileId = profRows[0]?.id;
      if (profileId === undefined) throw new Error('no profile');

      // Seed 490 done (300 scored on profileId + 190 unscored) and 30 pending.
      await sql.query(
        `WITH nums AS (SELECT generate_series(1, 520) AS i),
         ins AS (
           INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at, enrich_state, pending_reason, enrichment_counted)
           SELECT $1, 10000 + i, 'u_' || i, true,
                  $2::timestamptz - (i || ' minutes')::interval,
                  $2::timestamptz - (i || ' minutes')::interval,
                  CASE WHEN i <= 490 THEN 'done' ELSE 'pending' END,
                  CASE WHEN i <= 490 THEN NULL ELSE 'new' END,
                  (i <= 490)
           FROM nums
           RETURNING id, github_id, first_starred_at, enrich_state
         ),
         ins_facts AS (
           INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state, enriched_at)
           SELECT id, $1, true, false, false, first_starred_at, enrich_state,
                  CASE WHEN enrich_state = 'done' THEN $2::timestamptz ELSE NULL END
           FROM ins
         )
         INSERT INTO person_profile_scores (person_id, project_id, profile_id, profile_version, effective_level, effective_source, scored_at)
         SELECT id, $1, $3, 1, 'high', 'agent', $2::timestamptz
         FROM ins WHERE github_id <= 10300`,
        [project.id, clock.now().toISOString(), profileId],
      );

      const csvText = async (res: Response) => Buffer.from(await res.arrayBuffer()).toString('utf8');

      // 1. Free with used = 490 <= 500: exports ONLY done (490 rows, zero pending) across scored + byStar.
      fakeCheck.setRepo('acme/exp', { repoId: 88_101, ownerId: 88_001, stargazerCount: 520, status: 'free' });
      const freeRes = await api.request('GET', `/api/projects/exp/export.csv?sort=profile:${profileId}`, {
        cookie: ownerCookie,
      });
      expect(freeRes.status).toBe(200);
      expect(freeRes.headers.get('content-disposition')).toBe('attachment; filename="gitaudience-exp-stargazers.csv"');
      const freeTable = table(await csvText(freeRes));
      expect(freeTable.rows).toHaveLength(490);
      expect(freeTable.rows.every((r) => r['Enrichment state'] === 'done')).toBe(true);

      // Filter on pending only in free -> 0 rows exported.
      const pendingOnlyFilter = encodeURIComponent(JSON.stringify({ states: ['pending'] }));
      const pendingOnly = await api.request('GET', `/api/projects/exp/export.csv?filter=${pendingOnlyFilter}`, {
        cookie: ownerCookie,
      });
      expect(pendingOnly.status).toBe(200);
      expect(table(await csvText(pendingOnly)).rows).toHaveLength(0);

      // 2. Add 15 more done (total used = 505 > 500) -> free refuses with 403 project_limit_exceeded.
      await sql.query(
        `UPDATE people SET enrich_state = 'done', pending_reason = NULL, enrichment_counted = true WHERE project_id = $1 AND github_id BETWEEN 10491 AND 10505`,
        [project.id],
      );
      await sql.query(
        `UPDATE person_facts f SET enrich_state = 'done', enriched_at = $2::timestamptz
         FROM people p WHERE f.person_id = p.id AND p.project_id = $1 AND p.github_id BETWEEN 10491 AND 10505`,
        [project.id, clock.now().toISOString()],
      );
      const blocked = await api.request('GET', '/api/projects/exp/export.csv', { cookie: ownerCookie });
      expect(blocked.status).toBe(403);
      expect(((await blocked.json()) as { code: string }).code).toBe('project_limit_exceeded');

      // 3. Badge added + verified (unlimited) -> exports all 520 rows (505 done + 15 pending).
      fakeCheck.setRepo('acme/exp', { repoId: 88_101, ownerId: 88_001, stargazerCount: 520, status: 'badge' });
      const verified = await api.request('POST', '/api/projects/exp/entitlement/check', {
        cookie: ownerCookie,
        body: { force: true },
      });
      expect(verified.status).toBe(200);
      const unlimited = await api.request('GET', '/api/projects/exp/export.csv', { cookie: ownerCookie });
      expect(unlimited.status).toBe(200);
      expect(table(await csvText(unlimited)).rows).toHaveLength(520);

      // 4. DEMO_MODE=true -> uncapped export (520 rows) with ZERO calls to fake-check!
      await sql.query(`UPDATE instance_settings SET fixture = $1::jsonb`, [
        JSON.stringify({
          scenario: 'demo',
          seed: 1,
          now: clock.now().toISOString(),
          stage: 'full',
          generator_version: 25,
        }),
      ]);
      fakeCheck.clearRequests();
      const demoApi = await bootstrapApi({
        source: { DATABASE_URL: db.url('api'), PUBLIC_URL: TEST_PUBLIC_URL, DEMO_MODE: 'true', LOG_LEVEL: 'silent' },
        port: 0,
        consoleDir: null,
        clock,
        checkEndpoint: fakeCheck.endpoint,
      });
      try {
        const base = (await demoApi.getUrl()).replace('[::1]', 'localhost').replace('127.0.0.1', 'localhost');
        const demoRes = await fetch(`${base}/api/projects/exp/export.csv`);
        expect(demoRes.status).toBe(200);
        expect(table(await csvText(demoRes)).rows).toHaveLength(520);
        expect(fakeCheck.checkRequests()).toHaveLength(0);
      } finally {
        await demoApi.close();
      }
    } finally {
      await api.close();
      await fakeCheck.close();
      await db.drop();
    }
  });
});
