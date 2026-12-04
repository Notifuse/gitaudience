import { EMPLOYER_KEY_VERSION, type EmployerRef, employerKey, type JobSink, projectPerson } from '@gitaudience/shared';
import {
  makeConfigVersion,
  makeEnrichment,
  makeMember,
  makePayload,
  makePerson,
  setOverride,
} from '@test/factories/index.js';
import { type Change, diff, snapshot } from '@test/support/db-diff.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { fixedNow, silentLog } from '@test/support/runtime.js';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Executor } from '../client.js';
import { migrationsDir } from '../migrations-dir.js';
import { runMigrate } from '../migrator/run.js';
import { readEmployerKeyVersion, readPersonProjectionSource, readStoredProjections } from './read.js';
import { recomputeEmployerKeys } from './write.js';

const NOW = new Date('2026-11-17T16:00:00.000Z');
const DECIDED = '2026-11-17T13:00:00.000Z';

/**
 * The key function of a hypothetical version 2: `acme.example` becomes a
 * generic domain, so Acme is keyed by its name; every other key keeps its
 * form.
 */
const keyV2 = (employer: EmployerRef | null): string | null => {
  const key = employerKey(employer);
  return key === 'acme.example' ? 'name:acme' : key;
};

/** Another version where the earlier employer of the corrected people (Initech) changes its key too. */
const keyBoth = (employer: EmployerRef | null): string | null => {
  const key = keyV2(employer);
  return key === 'initech.example' ? 'name:initech' : key;
};

let db: TestDatabase;
let superuser: Pool;
let exec: Executor;
let owner: number;
const ids: Record<string, number> = {};

/** One sink per transaction, in order: the test sees in which transaction a job was sent. */
function sinks(): { jobsFor: (tx: Executor) => JobSink; sent: RecordingJobSink[] } {
  const sent: RecordingJobSink[] = [];
  return {
    sent,
    jobsFor: () => {
      const sink = new RecordingJobSink();
      sent.push(sink);
      return sink;
    },
  };
}

const initech = makePayload({ employer: { name: 'Initech', domain: 'initech.example', source: 's1' } });
const acmeEmployer = { value: { name: 'Acme', domain: 'acme.example' } };

/** An owner's decision on the values of Initech after the correction of the employer to Acme (model §4.6). */
const acmeRef = { name: 'Acme', domain: 'acme.example' };
const initechEmployer = { name: 'Initech', domain: 'initech.example' };
const decision = (kind: 'confirm' | 'clear', by: number) => [
  {
    decision: kind,
    from_employer_key: 'initech.example',
    from_employers: [initechEmployer],
    to_employer_key: 'acme.example',
    to_employer: acmeRef,
    by,
    at: DECIDED,
  },
];

beforeAll(async () => {
  db = await createTestDatabase();
  superuser = db.pool('superuser');
  exec = createDb(db.pool('worker'));
  owner = (await makeMember(exec)).id;
  const configV1 = await makeConfigVersion(exec, { version: 1 });
  await superuser.query('UPDATE projects SET config_version = 1 WHERE id = $1', [configV1.projectId]);
  // At Acme by the agent: its company values carry acme.example.
  const acme = await makePerson(exec);
  await makeEnrichment(exec, { personId: acme.id });
  // At Initech by the agent, corrected to Acme; the values of Initech confirmed for Acme, and a correction of a
  // company fact given for Acme.
  const confirmed = await makePerson(exec);
  await makeEnrichment(exec, { personId: confirmed.id, payload: initech });
  await setOverride(exec, { personId: confirmed.id, field: 'employer', entry: acmeEmployer, actor: owner });
  await setOverride(exec, {
    personId: confirmed.id,
    field: 'company_facts',
    entry: decision('confirm', owner),
    actor: owner,
  });
  await setOverride(exec, {
    personId: confirmed.id,
    field: 'facts.industry',
    entry: { value: 'fintech', employer_key: 'acme.example', employer: { name: 'Acme', domain: 'acme.example' } },
    actor: owner,
  });
  // The same, the values of Initech cleared.
  const cleared = await makePerson(exec);
  await makeEnrichment(exec, { personId: cleared.id, payload: initech });
  await setOverride(exec, { personId: cleared.id, field: 'employer', entry: acmeEmployer, actor: owner });
  await setOverride(exec, {
    personId: cleared.id,
    field: 'company_facts',
    entry: decision('clear', owner),
    actor: owner,
  });
  // The same, no decision yet: the values of Initech wait (company_facts_pending).
  const pending = await makePerson(exec);
  await makeEnrichment(exec, { personId: pending.id, payload: initech });
  await setOverride(exec, { personId: pending.id, field: 'employer', entry: acmeEmployer, actor: owner });
  // A generic domain (keyed by the name), no employer, never enriched.
  const generic = await makePerson(exec);
  await makeEnrichment(exec, {
    personId: generic.id,
    payload: makePayload({ employer: { name: 'Jane Doe Studio', domain: 'gmail.com', source: 's1' } }),
  });
  const none = await makePerson(exec);
  await makeEnrichment(exec, { personId: none.id, payload: makePayload({ employer: 'unknown' }) });
  const fresh = await makePerson(exec);
  Object.assign(ids, {
    acme: acme.id,
    confirmed: confirmed.id,
    cleared: cleared.id,
    pending: pending.id,
    generic: generic.id,
    none: none.id,
    fresh: fresh.id,
  });
});
afterAll(async () => {
  await db.drop();
});

async function keys(): Promise<Record<number, string | null>> {
  const { rows } = await superuser.query('SELECT person_id, employer_key FROM person_facts ORDER BY person_id');
  return Object.fromEntries(rows.map((row) => [Number(row.person_id), row.employer_key]));
}

const id = (name: string): number => {
  const value = ids[name];
  if (value === undefined) throw new Error(`no person ${name}`);
  return value;
};

/** The company values of a person: fact, value and employer. */
async function companyValues(personId: number) {
  const { rows } = await superuser.query(
    `SELECT fact_key, value_norm, employer_key FROM person_fact_values
     WHERE person_id = $1 AND scope = 'company' ORDER BY fact_key, value_norm`,
    [personId],
  );
  return rows;
}

const initechValues = [
  { fact_key: 'company_size', value_norm: '51-200', employer_key: 'initech.example' },
  { fact_key: 'competitor_tool', value_norm: 'unknown', employer_key: 'initech.example' },
  { fact_key: 'industry', value_norm: 'saas', employer_key: 'initech.example' },
];

/**
 * A rebuild of the projections from `people` and the current enrichment,
 * with the key function `keyOf`, gives the stored `person_fact_values`,
 * `employer_key` and `company_facts_pending` (T17.9).
 */
async function expectRebuildEqual(keyOf: (employer: EmployerRef | null) => string | null): Promise<void> {
  for (const personId of Object.values(ids)) {
    const source = await readPersonProjectionSource(exec, personId);
    if (source === null) throw new Error(`no person ${personId}`);
    const rebuilt = projectPerson({ ...source, keyOf });
    const stored = await readStoredProjections(exec, personId);
    expect(stored.factValues, `person_fact_values of ${personId}`).toEqual(rebuilt.factValues);
    const { rows } = await superuser.query(
      'SELECT employer_key, company_facts_pending FROM person_facts WHERE person_id = $1',
      [personId],
    );
    expect(rows[0], `person_facts of ${personId}`).toEqual({
      employer_key: rebuilt.employer?.key ?? null,
      company_facts_pending: rebuilt.companyFactsPending,
    });
  }
}

describe('recomputeEmployerKeys (model §4.6, #81, v16)', () => {
  it('T17.9 recomputes every employer_key on the effective values, by slices; the old key reported on the values and the corrections', async () => {
    expect(Object.values(await keys())).toEqual([
      'acme.example',
      'acme.example',
      'acme.example',
      'acme.example',
      'name:jane doe studio',
      null,
      null,
    ]);
    await expectRebuildEqual(employerKey);
    expect(await companyValues(id('pending'))).toEqual(initechValues);
    const before = await snapshot(superuser);
    const { jobsFor, sent } = sinks();

    // Slices of 3 people instead of 1 000: 7 people → 3 transactions, the last one with 1 person.
    const result = await recomputeEmployerKeys(exec, jobsFor, { now: NOW, version: 2, keyOf: keyV2, sliceSize: 3 });
    expect(result).toEqual({ people: 7, changed: 4, slices: 3 });

    const changes = diff(before, await snapshot(superuser));
    // Only these columns change: the version, the keys of person_facts and person_fact_values, and the
    // employer_key kept in people.overrides; no row inserted or deleted (no person_events).
    const allowed: Record<string, string[]> = {
      instance_settings: ['employer_key_version'],
      people: ['overrides'],
      person_facts: ['employer_key'],
      person_fact_values: ['employer_key'],
    };
    for (const change of changes) {
      if (!('changed' in change)) throw new Error(`${change.table} ${change.key}: a row inserted or deleted`);
      expect(allowed[change.table] ?? []).toEqual(expect.arrayContaining(Object.keys(change.changed)));
    }
    expect(changes.filter((change) => change.table === 'instance_settings')).toEqual([
      { table: 'instance_settings', key: 'true', changed: { employer_key_version: [EMPLOYER_KEY_VERSION, 2] } },
    ]);
    const key = (personId: number, from: string, to: string): Change => ({
      table: 'person_facts',
      key: String(personId),
      changed: { employer_key: [from, to] },
    });
    expect(changes.filter((change) => change.table === 'person_facts')).toEqual([
      key(id('acme'), 'acme.example', 'name:acme'),
      key(id('confirmed'), 'acme.example', 'name:acme'),
      key(id('cleared'), 'acme.example', 'name:acme'),
      key(id('pending'), 'acme.example', 'name:acme'),
    ]);
    // The values of Acme carry the new key; those of Initech (another employer) keep theirs.
    expect((await companyValues(id('acme'))).map((row) => row.employer_key)).toEqual([
      'name:acme',
      'name:acme',
      'name:acme',
    ]);
    expect(await companyValues(id('pending'))).toEqual(initechValues);
    // The corrections: facts.<key>.employer_key and to_employer_key reported, from_employer_key (Initech) kept.
    const { rows } = await superuser.query('SELECT id, overrides FROM people WHERE id = ANY($1) ORDER BY id', [
      [id('confirmed'), id('cleared')],
    ]);
    expect(rows[0].overrides['facts.industry'].employer_key).toBe('name:acme');
    expect(rows[0].overrides.company_facts).toEqual([
      expect.objectContaining({ from_employer_key: 'initech.example', to_employer_key: 'name:acme' }),
    ]);
    expect(rows[1].overrides.company_facts).toEqual([
      expect.objectContaining({
        decision: 'clear',
        from_employer_key: 'initech.example',
        to_employer_key: 'name:acme',
      }),
    ]);
    // A rebuild with the function of version 2 gives the same values, the same eligibility and pending flags:
    // the correction, the confirmed values and the cleared ones keep their state.
    await expectRebuildEqual(keyV2);
    // companies.recompute once, in the last transaction (the only one that asked for a sink).
    expect(sent.map((sink) => sink.names())).toEqual([['companies.recompute']]);
  });

  it('T17.9 run again: no key changes; the version is written and the job sent again', async () => {
    const before = await snapshot(superuser);
    const { jobsFor, sent } = sinks();
    expect(await recomputeEmployerKeys(exec, jobsFor, { now: NOW, version: 2, keyOf: keyV2, sliceSize: 3 })).toEqual({
      people: 7,
      changed: 0,
      slices: 3,
    });
    expect(diff(before, await snapshot(superuser))).toEqual([]);
    expect(sent.map((sink) => sink.names())).toEqual([['companies.recompute']]);
  });

  it('T17.9 resumed after an interruption (keys already right, version not written): no key changes, job and version', async () => {
    // Back to the keys of version 1, interrupted in its last transaction: an empty slice (7 people, slices of 7).
    const failing: JobSink = {
      send: async () => {
        throw new Error('interrupted');
      },
    };
    await expect(recomputeEmployerKeys(exec, () => failing, { now: NOW, version: 1, sliceSize: 7 })).rejects.toThrow(
      'interrupted',
    );
    expect(Object.values(await keys()).slice(0, 4)).toEqual([
      'acme.example',
      'acme.example',
      'acme.example',
      'acme.example',
    ]);
    expect(await readEmployerKeyVersion(exec)).toBe(2);
    await expectRebuildEqual(employerKey);

    const before = await snapshot(superuser);
    const { jobsFor, sent } = sinks();
    expect(await recomputeEmployerKeys(exec, jobsFor, { now: NOW, version: 1, sliceSize: 7 })).toEqual({
      people: 7,
      changed: 0,
      slices: 2,
    });
    expect(diff(before, await snapshot(superuser))).toEqual([
      { table: 'instance_settings', key: 'true', changed: { employer_key_version: [2, 1] } },
    ]);
    expect(sent.map((sink) => sink.names())).toEqual([['companies.recompute']]);
  });

  it('T17.9 without anybody: the version is written (the row created if missing), nothing is sent', async () => {
    const empty = await createTestDatabase();
    try {
      const emptyDb = createDb(empty.pool('worker'));
      await empty.pool('superuser').query('DELETE FROM instance_settings');
      expect(await readEmployerKeyVersion(emptyDb)).toBeNull();
      const { jobsFor, sent } = sinks();
      expect(await recomputeEmployerKeys(emptyDb, jobsFor, { now: NOW })).toEqual({ people: 0, changed: 0, slices: 1 });
      expect(await readEmployerKeyVersion(emptyDb)).toBe(EMPLOYER_KEY_VERSION);
      expect(sent).toEqual([]);
    } finally {
      await empty.drop();
    }
  });

  it('T17.9 migrate calls it only when the stored version differs or is null', async () => {
    const migrate = () =>
      runMigrate({
        connectionString: db.url('migrate'),
        migrationsDir,
        now: fixedNow(),
        sleep: async () => undefined,
        log: silentLog,
      });
    const jobs = async () =>
      Number(
        (
          await superuser.query(
            "SELECT count(*) FROM pgboss.job WHERE name = 'companies.recompute' AND state = 'created'",
          )
        ).rows[0].count,
      );
    const first = id('acme');
    await superuser.query("UPDATE person_facts SET employer_key = 'stale' WHERE person_id = $1", [first]);

    // Same version: not called, the stale key stays.
    await migrate();
    expect((await keys())[first]).toBe('stale');
    expect(await jobs()).toBe(0);

    // Version null: recomputed, the job sent in its transaction (it exists after the commit).
    await superuser.query('UPDATE instance_settings SET employer_key_version = NULL');
    await migrate();
    expect((await keys())[first]).toBe('acme.example');
    expect(await readEmployerKeyVersion(exec)).toBe(EMPLOYER_KEY_VERSION);
    expect(await jobs()).toBe(1);

    // Another version: recomputed again.
    await superuser.query("UPDATE person_facts SET employer_key = 'stale' WHERE person_id = $1", [first]);
    await superuser.query('UPDATE instance_settings SET employer_key_version = 99');
    await migrate();
    expect((await keys())[first]).toBe('acme.example');
    expect(await readEmployerKeyVersion(exec)).toBe(EMPLOYER_KEY_VERSION);
  });

  it('T17.9 (v16) the key of an earlier employer changes too: the keys of the decisions company_facts, of the values and company_facts_pending follow it in the same transaction; no confirm nor clear is lost', async () => {
    await expectRebuildEqual(employerKey);
    const pendingBefore = await superuser.query(
      'SELECT person_id, company_facts_pending FROM person_facts ORDER BY person_id',
    );
    const before = await snapshot(superuser);
    const { jobsFor } = sinks();
    await recomputeEmployerKeys(exec, jobsFor, { now: NOW, version: 3, keyOf: keyBoth, sliceSize: 3 });
    // Only the keys move (and company_facts_pending, recomputed); no row inserted or deleted.
    for (const change of diff(before, await snapshot(superuser))) {
      if (!('changed' in change)) throw new Error(`${change.table} ${change.key}: a row inserted or deleted`);
    }
    const { rows } = await superuser.query('SELECT id, overrides FROM people WHERE id = ANY($1) ORDER BY id', [
      [id('confirmed'), id('cleared')],
    ]);
    for (const row of rows) {
      expect(row.overrides.company_facts).toEqual([
        expect.objectContaining({ from_employer_key: 'name:initech', to_employer_key: 'name:acme' }),
      ]);
    }
    expect((await companyValues(id('pending'))).map((row) => row.employer_key)).toEqual([
      'name:initech',
      'name:initech',
      'name:initech',
    ]);
    // A rebuild with the function of this version gives the same values, eligibility and pending flags.
    await expectRebuildEqual(keyBoth);
    expect(
      (await superuser.query('SELECT person_id, company_facts_pending FROM person_facts ORDER BY person_id')).rows,
    ).toEqual(pendingBefore.rows);
  });

  it('T17.9 (v16) two confirm, Initech then Acme then Globex: only the key of Initech changes; every stored key is recomputed from the identity of its employer, nothing is guessed from the values', async () => {
    const { id: personId } = await makePerson(exec);
    await makeEnrichment(exec, { personId, payload: initech });
    const override = (field: string, entry: Record<string, unknown> | unknown[], at: string) =>
      setOverride(exec, { personId, field, entry, actor: owner }, { now: new Date(at) });
    await override('employer', acmeEmployer, DECIDED);
    const [first] = decision('confirm', owner);
    if (first === undefined) throw new Error('no decision');
    await override('company_facts', [first], DECIDED);
    const globex = { name: 'Globex', domain: 'globex.example' };
    const at = '2026-11-17T14:00:00.000Z';
    const second = {
      ...first,
      from_employer_key: 'acme.example',
      from_employers: [acmeRef],
      to_employer_key: 'globex.example',
      to_employer: globex,
      at,
    };
    await override('employer', { value: globex }, at);
    await override('company_facts', [first, second], at);
    const source = await readPersonProjectionSource(exec, personId);
    if (source === null) throw new Error('no person');
    // The ambiguity: Initech keyed acme.example gives the same projection; the values alone cannot tell.
    const projected = projectPerson(source);
    expect(
      projectPerson({
        ...source,
        keyOf: (employer) => (employer?.domain === 'initech.example' ? 'acme.example' : employerKey(employer)),
      }),
    ).toEqual(projected);
    expect(projected.factValues.some((row) => row.scope === 'company' && row.employerKey === 'globex.example')).toBe(
      true,
    );

    const onlyInitech = (employer: EmployerRef | null) =>
      employerKey(employer) === 'initech.example' ? 'name:initech' : employerKey(employer);
    const { jobsFor } = sinks();
    await recomputeEmployerKeys(exec, jobsFor, { now: NOW, version: 4, keyOf: onlyInitech });
    const updated = await readPersonProjectionSource(exec, personId);
    expect(updated?.overrides.company_facts).toEqual([{ ...first, from_employer_key: 'name:initech' }, second]);
    // The projections rebuilt from their sources with this function: the confirmed values stay at Globex.
    const rebuilt = projectPerson({ ...(updated ?? source), keyOf: onlyInitech });
    expect((await readStoredProjections(exec, personId)).factValues).toEqual(rebuilt.factValues);
    const { rows } = await superuser.query(
      'SELECT employer_key, company_facts_pending FROM person_facts WHERE person_id = $1',
      [personId],
    );
    expect(rows[0]).toEqual({ employer_key: 'globex.example', company_facts_pending: rebuilt.companyFactsPending });
  });

  it('T17.9 (v16) the earlier employer of a clear loses its key: the clear stays, person_fact_values and person_facts.facts rebuilt together from the same projection', async () => {
    const { id: personId } = await makePerson(exec);
    await makeEnrichment(exec, { personId, payload: initech });
    await setOverride(exec, { personId, field: 'employer', entry: acmeEmployer, actor: owner });
    await setOverride(exec, { personId, field: 'company_facts', entry: decision('clear', owner), actor: owner });
    const noInitech = (employer: EmployerRef | null) =>
      employerKey(employer) === 'initech.example' ? null : employerKey(employer);
    const { jobsFor } = sinks();
    await recomputeEmployerKeys(exec, jobsFor, { now: NOW, version: 5, keyOf: noInitech });
    // The values of Initech stay cleared: each company fact a single row unknown, in the values and in the facts.
    expect((await companyValues(personId)).map((row) => [row.fact_key, row.value_norm])).toEqual([
      ['company_size', 'unknown'],
      ['competitor_tool', 'unknown'],
      ['industry', 'unknown'],
    ]);
    const { rows } = await superuser.query('SELECT facts FROM person_facts WHERE person_id = $1', [personId]);
    expect(rows[0].facts).toMatchObject({ company_size: 'unknown', competitor_tool: 'unknown', industry: 'unknown' });
    const source = await readPersonProjectionSource(exec, personId);
    if (source === null) throw new Error('no person');
    const rebuilt = projectPerson({ ...source, keyOf: noInitech });
    expect((await readStoredProjections(exec, personId)).factValues).toEqual(rebuilt.factValues);
    expect(rows[0].facts).toEqual(rebuilt.facts);
  });

  it('T17.9 (v16) a full slice of 1 000 people to rebuild, ten values each: written in one transaction, under the limit of parameters of PostgreSQL', async () => {
    const full = await createTestDatabase();
    try {
      const fullDb = createDb(full.pool('worker'));
      const sql = full.pool('superuser');
      const fullConfig = await makeConfigVersion(fullDb, { version: 1 });
      const payload = makePayload({
        facts: {
          ...makePayload().facts,
          roles: {
            values: ['backend', 'devops', 'data'].map((key) => ({ key, source: 's1' })),
          },
        },
      });
      // People enriched whose projections are not written yet (an arrangement: the recompute rebuilds them).
      await sql.query(
        `INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at)
        SELECT $1, 500000 + n, 'p' || n, true, $2, $2 FROM generate_series(1, 1000) AS n`,
        [fullConfig.projectId, NOW],
      );
      await sql.query(
        `INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state)
        SELECT id, project_id, true, false, false, $1, 'pending' FROM people`,
        [NOW],
      );
      await sql.query(
        `INSERT INTO enrichments (project_id, person_id, lock_id, created_at, config_version, profile_versions, payload, crawl_dossier, review_state)
         SELECT project_id, id, md5(id::text)::uuid, $1, 1, '{}', $2, '{}', 'ok' FROM people`,
        [NOW, JSON.stringify(payload)],
      );
      await sql.query('UPDATE people p SET current_enrichment_id = e.id FROM enrichments e WHERE e.person_id = p.id');
      const { jobsFor } = sinks();
      expect(await recomputeEmployerKeys(fullDb, jobsFor, { now: NOW })).toMatchObject({ people: 1000, slices: 2 });
      const { rows } = await sql.query('SELECT count(*)::int AS n FROM person_fact_values');
      expect(rows).toEqual([{ n: 10_000 }]);
    } finally {
      await full.drop();
    }
  });
});

describe('the key of the earlier employer of a decision (revue de l’étape 9)', () => {
  it('T17.9 when the first identity of a decision has no key any more, from_employer_key keeps its historical key', async () => {
    const { id: personId } = await makePerson(exec);
    await makeEnrichment(exec, { personId, payload: initech });
    await setOverride(
      exec,
      { personId, field: 'employer', entry: acmeEmployer, actor: owner },
      { now: new Date(DECIDED) },
    );
    const [first] = decision('clear', owner);
    if (first === undefined) throw new Error('no decision');
    const both = { ...first, from_employers: [initechEmployer, { name: 'Initech Group', domain: 'group.example' }] };
    await setOverride(
      exec,
      { personId, field: 'company_facts', entry: [both], actor: owner },
      { now: new Date(DECIDED) },
    );
    // A key function that gives Initech no key any more, and the second identity its own.
    const noInitech = (employer: EmployerRef | null) =>
      employer?.domain === 'initech.example' ? null : employerKey(employer);
    const { jobsFor } = sinks();
    await recomputeEmployerKeys(exec, jobsFor, { now: NOW, version: 7, keyOf: noInitech });
    const updated = await readPersonProjectionSource(exec, personId);
    expect(updated?.overrides.company_facts?.[0]?.from_employer_key).toBe('initech.example');
  });
});
