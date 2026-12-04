import { createDb, type Executor } from '@gitaudience/db';
import { recomputeCompanies } from '@gitaudience/db/companies/write';
import { writeGithubEmails } from '@gitaudience/db/lifecycle/write';
import { makePerson, makePersonInState, makeProject, makeStar } from '@test/factories/index.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkInvariants, findInvariantViolations, INVARIANT_SLICE, InvariantsError } from './invariants.js';

let db: TestDatabase;
let superuser: Pool;
let executor: Executor;
let projectId: number;
const NOW = new Date('2026-11-17T14:00:00.000Z');

beforeAll(async () => {
  db = await createTestDatabase();
  superuser = db.pool('superuser');
  executor = createDb(superuser);
  projectId = (await makeProject(executor, { repoFullName: 'acme/app' })).id;
  // Every state, built by the events of the table (never by UPDATE).
  for (const state of ['pending', 'done', 'to_review', 'skipped', 'error'] as const) {
    await makePersonInState(executor, state, { projectId });
  }
  // (v16) A public email on the profile: its person_emails row from_github, written through lifecycle as the sync does.
  const withEmail = await makePerson(executor, { projectId, email: 'found.here@example.com' });
  await executor.transaction((tx) =>
    writeGithubEmails(tx, projectId, [{ personId: withEmail.id, before: null, after: 'found.here@example.com' }], NOW),
  );
  // As the sync writes them (fiche 12): each person of the audience has an active star on the project's
  // repository, and an ordinary profile (followers and public repositories), so not suspect.
  const { rows } = await superuser.query<{ id: number }>('SELECT id FROM people ORDER BY id');
  for (const row of rows) await makeStar(executor, { projectId, personId: row.id });
  await superuser.query('UPDATE people SET followers = 1, public_repos = 1');
  // The end of a generation (step 9): the companies recomputed (the person done works at Acme).
  await executor.transaction((tx) => recomputeCompanies(tx, projectId, NOW));
});
afterAll(async () => {
  await db.drop();
});

/** Runs `corrupt` as superuser (a base the generator would never write), checks, then puts it back. */
async function violationsAfter(corrupt: string, restore: string): Promise<string[]> {
  await superuser.query(corrupt);
  try {
    return await findInvariantViolations(createDb(db.pool('worker')), { kind: 'database' });
  } finally {
    await superuser.query(restore);
  }
}

describe('checkInvariants (fiche 23)', () => {
  it('a base built by the write functions has no gap', async () => {
    await expect(checkInvariants(createDb(db.pool('worker')), { kind: 'database' })).resolves.toBeUndefined();
  });

  it('a person in the audience without an active star on an "own" repository is a gap (fiche 12)', async () => {
    const violations = await violationsAfter(
      `UPDATE stars SET removed_at = '2026-11-17T00:00:00Z' WHERE id = (SELECT min(id) FROM stars)`,
      'UPDATE stars SET removed_at = NULL',
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/in_audience is true with no active star/);
  });

  it('database scope without exclusions retains the historical active-star/public-count check', async () => {
    const { rows } = await superuser.query<{ id: number; n: number }>(
      `SELECT p.id, (SELECT count(*)::int FROM stars WHERE project_id = p.id AND removed_at IS NULL) AS n FROM projects p LIMIT 1`,
    );
    const project = rows[0];
    if (project === undefined) throw new Error('no project');
    const inserted = await superuser.query<{ id: number }>(
      `INSERT INTO sync_runs (kind, project_id, started_at, finished_at, status, detail) VALUES ('own_repo', $1, $2, $2, 'complete', $3) RETURNING id`,
      [project.id, new Date('2026-11-18T00:00:00Z'), { read: project.n, expected: project.n }],
    );
    await superuser.query('UPDATE projects SET stargazer_count_api = $1 WHERE id = $2', [project.n, project.id]);
    try {
      expect(await findInvariantViolations(createDb(db.pool('worker')), { kind: 'database' })).toEqual([]);
      const violations = await violationsAfter(
        `UPDATE stars SET removed_at = '2026-11-18T00:00:00Z' WHERE id = (SELECT min(id) FROM stars WHERE project_id = ${project.id})`,
        'UPDATE stars SET removed_at = NULL',
      );
      expect(violations).toContain(`repository acme/app: ${project.n - 1} active stars for ${project.n} expected`);
    } finally {
      await superuser.query('DELETE FROM sync_runs WHERE id = $1', [inserted.rows[0]?.id]);
      await superuser.query('UPDATE projects SET stargazer_count_api = NULL WHERE id = $1', [project.id]);
    }
  });

  it('a suspect_auto that does not follow the rule of model §3 is a gap (fiche 12)', async () => {
    const violations = await violationsAfter(
      'UPDATE people SET followers = 0, public_repos = 0 WHERE id = (SELECT min(id) FROM people)',
      'UPDATE people SET followers = 1, public_repos = 1',
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/suspect_auto is false, the rule gives true/);
  });

  it('a closed pass of the starred lists with fewer lots done than expected, or incomplete without a failed lot, is a gap (fiche 13)', async () => {
    const { rows } = await superuser.query<{ id: number }>(
      `INSERT INTO sync_runs (project_id, kind, started_at, finished_at, status, expected, done)
       VALUES ($1, 'starred_new', now(), now(), 'complete', 2, 2) RETURNING id`,
      [projectId],
    );
    const runId = rows[0]?.id;
    await superuser.query(
      `INSERT INTO sync_run_lots (run_id, lot, first_person_id, last_person_id, finished_at) VALUES
       ($1, 0, 1, 3, now()), ($1, 1, 4, 6, now())`,
      [runId],
    );
    try {
      expect(await findInvariantViolations(createDb(db.pool('worker')), { kind: 'database' })).toEqual([]);
      const short = await violationsAfter(
        `UPDATE sync_runs SET done = 1 WHERE id = ${runId}`,
        `UPDATE sync_runs SET done = 2 WHERE id = ${runId}`,
      );
      expect(short).toEqual([`pass ${runId} (starred_new) closed complete with 1 of 2 lots`]);
      const incomplete = await violationsAfter(
        `UPDATE sync_runs SET status = 'incomplete' WHERE id = ${runId}`,
        `UPDATE sync_runs SET status = 'complete' WHERE id = ${runId}`,
      );
      expect(incomplete).toEqual([`pass ${runId} (starred_new) closed incomplete without a failed lot`]);
      // With a failed lot, an incomplete pass is coherent.
      const failed = await violationsAfter(
        `UPDATE sync_runs SET status = 'incomplete' WHERE id = ${runId}; UPDATE sync_run_lots SET failed = true WHERE run_id = ${runId} AND lot = 1`,
        `UPDATE sync_runs SET status = 'complete' WHERE id = ${runId}; UPDATE sync_run_lots SET failed = false WHERE run_id = ${runId}`,
      );
      expect(failed).toEqual([]);
    } finally {
      await superuser.query('DELETE FROM sync_runs WHERE id = $1', [runId]);
    }
  });

  it('a view audience_repo_counts not empty without repo_counts_refreshed_at is a gap (fiche 13, #91 (3))', async () => {
    const { rows } = await superuser.query<{ id: number }>(
      `INSERT INTO github_repos (github_id, full_name, meta_updated_at) VALUES (424242, 'a/b', now()) RETURNING id`,
    );
    const repoId = rows[0]?.id;
    await superuser.query(
      `INSERT INTO audience_stars (person_id, project_id, repo_id, starred_at) SELECT id, project_id, $1, now() FROM people ORDER BY id LIMIT 3`,
      [repoId],
    );
    try {
      await superuser.query('REFRESH MATERIALIZED VIEW audience_repo_counts');
      const found = await violationsAfter(
        'UPDATE instance_settings SET repo_counts_refreshed_at = NULL',
        `UPDATE instance_settings SET repo_counts_refreshed_at = '2026-11-18T00:00:00Z'`,
      );
      expect(found).toEqual(['audience_repo_counts is not empty, and repo_counts_refreshed_at is null']);
      expect(await findInvariantViolations(createDb(db.pool('worker')), { kind: 'database' })).toEqual([]);
    } finally {
      await superuser.query('DELETE FROM audience_stars WHERE repo_id = $1', [repoId]);
      await superuser.query('DELETE FROM github_repos WHERE id = $1', [repoId]);
      await superuser.query('REFRESH MATERIALIZED VIEW audience_repo_counts');
    }
  });

  it('a person_facts row whose columns of the person differ from people is a gap', async () => {
    const found = await violationsAfter(
      "UPDATE person_facts SET country_code = 'FR' WHERE person_id = 2",
      'UPDATE person_facts SET country_code = NULL WHERE person_id = 2',
    );
    expect(found).toEqual(['person 2 (stargazer2): person_facts.countryCode is FR, people gives null']);
  });

  it('a person without person_facts row is a gap', async () => {
    const columns =
      'person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, country_code, employer_key, employer_name, facts, last_compare_starred_at, company_facts_pending, enrich_state, config_version, enriched_at';
    await superuser.query(`CREATE TEMP TABLE kept AS SELECT ${columns} FROM person_facts WHERE person_id = 1`);
    const found = await violationsAfter(
      'DELETE FROM person_facts WHERE person_id = 1',
      `INSERT INTO person_facts (${columns}) SELECT ${columns} FROM kept`,
    );
    expect(found).toEqual(['person 1 (stargazer1): no person_facts row']);
  });

  it('(v16) person_emails: from_github out of step with people.email, or a row without provenance, is a gap, without printing the address', async () => {
    const unmarked = await violationsAfter(
      'UPDATE person_emails SET from_github = false, removed_at = now() WHERE person_id = 6',
      'UPDATE person_emails SET from_github = true, removed_at = NULL WHERE person_id = 6',
    );
    expect(unmarked).toEqual([
      'person 6 (stargazer6): person_emails: 0 row(s) from_github, people.email gives 1',
      // (v16, #109) A removal without its member nor its event E21 is a gap too.
      'person 6: person_emails: 1 removal(s) without their author',
      'person 6: person_emails: 1 removal(s) without their event email_removed',
    ]);
    const orphan = await violationsAfter(
      `ALTER TABLE person_emails DROP CONSTRAINT person_emails_origin; INSERT INTO person_emails (person_id, project_id, email_norm, first_seen_at) VALUES (5, ${projectId}, 'nobody@example.com', now())`,
      'DELETE FROM person_emails WHERE person_id = 5; ALTER TABLE person_emails ADD CONSTRAINT person_emails_origin CHECK (from_github OR crawl_source_url IS NOT NULL OR removed_at IS NOT NULL)',
    );
    expect(orphan).toEqual(['person 5 (stargazer5): person_emails: 1 row(s) without a provenance']);
    for (const message of [...unmarked, ...orphan]) expect(message).not.toContain('@');
  });

  it('(v16, #109) the removals of addresses and the events email_removed pair by author, date and count; the role of the author is checked in the generated world only', async () => {
    const { rows: members } = await superuser.query<{ id: number; role: string }>(
      `INSERT INTO members (email, role) VALUES ('boss@example.test', 'owner'), ('mate@example.test', 'member')
       RETURNING id, role`,
    );
    const ownerId = members.find((row) => row.role === 'owner')?.id;
    const memberId = members.find((row) => row.role === 'member')?.id;
    const at = '2026-11-10T00:00:00Z';
    const later = '2026-11-11T00:00:00Z';
    const event = (actor: number | undefined, when: string) =>
      `INSERT INTO person_events (person_id, at, kind, actor, detail) VALUES (6, '${when}', 'email_removed', ${actor}, '{}')`;
    const crawl = `INSERT INTO person_emails (person_id, project_id, email_norm, crawl_source_url, first_seen_at) VALUES (6, ${projectId}, 'other@example.com', 'https://x.example/', '${at}')`;
    const restore = `DELETE FROM person_events WHERE kind = 'email_removed'; DELETE FROM person_emails WHERE email_norm = 'other@example.com'; UPDATE person_emails SET removed_by = NULL, removed_at = NULL`;
    const remove = (actor: number | undefined) =>
      `UPDATE person_emails SET removed_by = ${actor}, removed_at = '${at}' WHERE person_id = 6`;
    expect(await violationsAfter(`${remove(ownerId)}; ${event(ownerId, at)}`, restore)).toEqual([]);
    expect(await violationsAfter(remove(ownerId), restore)).toEqual([
      'person 6: person_emails: 1 removal(s) without their event email_removed',
    ]);
    // (T23.25) The row of the crawl made here has no enrichment: its address is in no dossier, a gap of its own.
    expect(await violationsAfter(`${crawl}; ${remove(ownerId)}; ${event(ownerId, at)}`, restore)).toEqual([
      'person 6 (stargazer6): person_emails: a row of the crawl absent from the dossier of its enrichment at its page',
      'person 6: person_emails: 1 removal(s) without their event email_removed',
    ]);
    expect(await violationsAfter(`${remove(ownerId)}; ${event(ownerId, later)}`, restore)).toEqual([
      'person 6: person_emails: 1 removal(s) without their event email_removed',
      'person 6: person_events: 1 event(s) email_removed without their removal',
    ]);
    // The role of the author is checked against the generated world only: in a base, an owner demoted since keeps
    // the removals he did (no history of the roles).
    expect(
      await violationsAfter(
        `${remove(ownerId)}; ${event(ownerId, at)}; UPDATE members SET role = 'member' WHERE id = ${ownerId}`,
        `${restore}; UPDATE members SET role = 'owner' WHERE id = ${ownerId}`,
      ),
    ).toEqual([]);
    expect(await violationsAfter(`${remove(memberId)}; ${event(memberId, at)}`, restore)).toEqual([]);
    await superuser.query('DELETE FROM members WHERE id = ANY($1)', [[ownerId, memberId]]);
  });

  it('(v16) a last_compare_starred_at that is not the latest star of a complete list on a comparison repository is a gap', async () => {
    const found = await violationsAfter(
      "UPDATE person_facts SET last_compare_starred_at = '2026-11-01T00:00:00Z' WHERE person_id = 3",
      'UPDATE person_facts SET last_compare_starred_at = NULL WHERE person_id = 3',
    );
    expect(found).toEqual(['person 3: last_compare_starred_at is 2026-11-01T00:00:00.000Z, the stars give null']);
  });

  it('(fiche 17) companies that differ from their full recomputation are a gap: a row changed, missing or unexpected', async () => {
    const changed = await violationsAfter(
      'UPDATE companies SET person_count = person_count + 1',
      'UPDATE companies SET person_count = person_count - 1',
    );
    expect(changed).toEqual([`project ${projectId} company acme.example: companies: differs from its recomputation`]);
    const moved = await violationsAfter(
      "UPDATE companies SET domain = 'gone.example'",
      "UPDATE companies SET domain = 'acme.example'",
    );
    expect(moved).toEqual([
      `project ${projectId} company acme.example: companies: missing, its recomputation has it`,
      `project ${projectId} company gone.example: companies: unexpected, its recomputation has none`,
    ]);
  });

  it('T23.25 (database scope) an enrichment whose reviewPayload does not give its server_review is a gap too', async () => {
    const violations = await violationsAfter(
      `UPDATE enrichments SET server_review = 'sensitive_text' WHERE id = (SELECT min(id) FROM enrichments)`,
      `UPDATE enrichments SET server_review = NULL WHERE id = (SELECT min(id) FROM enrichments)`,
    );
    expect(violations.some((gap) => /enrichments: reviewPayload/.test(gap))).toBe(true);
  });

  it('T23.25 (database scope, #145) a low confidence and sparse_profile left out of agent_review are admitted as a profile without any lead, with a page read or not; kept in agent_review, as a profile that is not empty', async () => {
    const target = '(SELECT min(id) FROM enrichments)';
    const lowAndSparse = `payload = jsonb_set(jsonb_set(payload, '{confidence}', '"low"'), '{flags}', '["sparse_profile"]')`;
    const restore = `UPDATE enrichments SET payload = jsonb_set(jsonb_set(payload, '{confidence}', '"high"'), '{flags}', '[]'), agent_review = NULL, crawl_dossier = jsonb_set(crawl_dossier, '{pages_visited}', '["https://acme.example/team"]') WHERE id = ${target}`;
    const gaps = (violations: string[]) => violations.filter((gap) => /enrichments: reviewPayload/.test(gap));
    // A page read: the profile without any lead, or not empty.
    expect(gaps(await violationsAfter(`UPDATE enrichments SET ${lowAndSparse} WHERE id = ${target}`, restore))).toEqual(
      [],
    );
    // No page read: the three classes (empty, not empty without a lead of insufficient_research, with a lead).
    const unread = `crawl_dossier = jsonb_set(crawl_dossier, '{pages_visited}', '[]')`;
    expect(
      gaps(await violationsAfter(`UPDATE enrichments SET ${lowAndSparse}, ${unread} WHERE id = ${target}`, restore)),
    ).toEqual([]);
    expect(
      gaps(
        await violationsAfter(
          `UPDATE enrichments SET ${lowAndSparse}, ${unread}, agent_review = 'low_confidence,flag:sparse_profile' WHERE id = ${target}`,
          restore,
        ),
      ),
    ).toEqual([]);
    // Still a gap: an agent reason that no class gives.
    expect(
      gaps(
        await violationsAfter(
          `UPDATE enrichments SET ${lowAndSparse}, agent_review = 'flag:sparse_profile' WHERE id = ${target}`,
          restore,
        ),
      ),
    ).toHaveLength(1);
  });

  it('a gap fails checkInvariants with the list', async () => {
    await superuser.query("UPDATE person_facts SET country_code = 'DE' WHERE person_id = 2");
    try {
      const error = await checkInvariants(createDb(db.pool('worker')), { kind: 'database' }).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(InvariantsError);
      expect((error as InvariantsError).violations).toHaveLength(1); // narrowed by the assertion above
    } finally {
      await superuser.query('UPDATE person_facts SET country_code = NULL WHERE person_id = 2');
    }
  });

  it('people are read by slices of 1,000; a gap after the first slice is found (slices of 2 here)', async () => {
    expect(INVARIANT_SLICE).toBe(1000);
    const { rows } = await superuser.query<{ id: number }>(
      'SELECT person_id AS id FROM person_facts ORDER BY person_id DESC LIMIT 1',
    );
    const last = rows[0];
    if (last === undefined) throw new Error('no person');
    expect(last.id).toBeGreaterThan(4);
    await superuser.query("UPDATE person_facts SET country_code = 'IT' WHERE person_id = $1", [last.id]);
    try {
      const violations = await findInvariantViolations(createDb(db.pool('worker')), { kind: 'database' }, 2);
      expect(violations).toEqual([expect.stringMatching(new RegExp(`^person ${last.id} `))]);
    } finally {
      await superuser.query('UPDATE person_facts SET country_code = NULL WHERE person_id = $1', [last.id]);
    }
  });
});
