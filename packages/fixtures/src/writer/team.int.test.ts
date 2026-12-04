import { createDb } from '@gitaudience/db';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findInvariantViolations } from '../invariants.js';
import { runSeed } from '../seed.js';
import { buildWorld } from '../world/build.js';
import { worldProfiles } from '../world/config.js';
import { peopleTeamPlan } from '../world/team.js';
import type { World } from '../world/types.js';

/**
 * Fiche 23, step 8 « Travail de l'équipe », the part of fiche 20 (v16 step
 * 9): suspects corrected both ways (E16), three exclusions (E20),
 * corrections of a `person` fact, of the employer and of a `company` fact,
 * a profile score set before any score (E15), three changes of employer
 * (`confirm`, `clear`, none), an address removed by an owner (E21), the
 * note of the team; written by the `write.ts`, `checkInvariants` green.
 */

const now = new Date('2026-11-18T00:00:00.000Z');
const options = { scenario: 'dev', seed: 1, now, stage: 'full' } as const;
let db: TestDatabase;
let world: World;

const sql = () => db.pool('superuser');

function githubIdOf(special: string): number {
  for (let index = 0; index < world.personCount; index += 1) {
    const person = world.person(index);
    if (person.intent.special === special) return person.githubId;
  }
  throw new Error(`no special case ${special} in the world`);
}

async function personOf(githubId: number) {
  const { rows } = await sql().query<{
    id: number;
    overrides: Record<string, unknown>;
    suspect_override: boolean | null;
  }>('SELECT id, overrides, suspect_override FROM people WHERE github_id = $1', [githubId]);
  return rows[0];
}

async function kinds(personId: number): Promise<Array<[string, string | null]>> {
  const { rows } = await sql().query<{ kind: string; role: string | null }>(
    `SELECT v.kind, m.role FROM person_events v LEFT JOIN members m ON m.id = v.actor
     WHERE v.person_id = $1 ORDER BY v.id`,
    [personId],
  );
  return rows.map((row) => [row.kind, row.role]);
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = buildWorld(options);
  await runSeed(createDb(db.pool('worker')), { ...options, reset: false });
});
afterAll(async () => {
  await db.drop();
});

describe('the work of the team on the people (fiche 23 step 8, fiche 20)', () => {
  it('suspect corrected both ways by the owner (E16), each with its event', async () => {
    const notSuspect = await personOf(githubIdOf('suspect_auto_counts'));
    const suspect = await personOf(githubIdOf('suspect_marked_by_owner'));
    expect([notSuspect?.suspect_override, suspect?.suspect_override]).toEqual([false, true]);
    for (const person of [notSuspect, suspect]) {
      expect(await kinds(person?.id ?? 0)).toContainEqual(['suspect_marked', 'owner']);
    }
  });

  it('three people excluded by the owner (E20): in excluded_people with counted and window_starred_at, their row deleted', async () => {
    const ids = ['excluded_1', 'excluded_2', 'excluded_3'].map(githubIdOf);
    const { rows } = await sql().query<{
      github_id: string;
      role: string;
      counted: boolean;
      window_starred_at: Date | null;
    }>(
      `SELECT e.github_id, m.role, e.counted, e.window_starred_at
         FROM excluded_people e JOIN members m ON m.id = e.excluded_by ORDER BY e.github_id`,
    );
    expect(rows.map((row) => [Number(row.github_id), row.role])).toEqual(
      [...ids].sort((a, b) => a - b).map((id) => [id, 'owner']),
    );
    // In dev, excluded_1..3 are active non-suspect audience members at exclusion time, so window_starred_at is set.
    expect(rows.every((row) => row.window_starred_at instanceof Date)).toBe(true);
    for (const id of ids) expect(await personOf(id)).toBeUndefined();
  });

  it('corrections (E15): a person fact, a correction removed, the employer then a company fact with its employer_key, profile scores set before any score', async () => {
    const role = await personOf(githubIdOf('override_role'));
    const removed = await personOf(githubIdOf('override_removed'));
    const employer = await personOf(githubIdOf('override_employer'));
    const { rows: profiles } = await sql().query<{ id: number; name: string }>(
      `SELECT t.id, t.current_name AS name FROM target_profiles t JOIN projects p ON p.id = t.project_id WHERE p.slug = 'orbit'`,
    );
    const p4 = profiles.find((row) => row.name === worldProfiles.p4.name)?.id;
    expect(role?.overrides).toMatchObject({
      'facts.seniority': { value: 'lead' },
      [`profiles.${p4}`]: { level: 'high', reason: null },
    });
    expect(removed?.overrides).toEqual({});
    expect((await kinds(removed?.id ?? 0)).filter(([kind]) => kind.startsWith('overrid'))).toEqual([
      ['overridden', 'owner'],
      ['override_removed', 'owner'],
    ]);
    const { name, slug } = world.specialNames.overrideEmployer;
    expect(employer?.overrides).toMatchObject({
      employer: { value: { name, domain: `${slug}.example` } },
      'facts.company_stage': {
        value: 'scaleup',
        employer: { name, domain: `${slug}.example` },
        employer_key: `${slug}.example`,
      },
    });
    // The score of P4, created after the enrichment of the person: a correction set before any score of the agent.
    const { rows: scores } = await sql().query<{ enrichment_id: number | null; effective_source: string }>(
      'SELECT enrichment_id, effective_source FROM person_profile_scores WHERE person_id = $1 AND profile_id = $2',
      [role?.id, p4],
    );
    expect(scores).toEqual([{ enrichment_id: null, effective_source: 'override' }]);
  });

  it('three changes of employer by correction: a confirm, a clear (a row unknown), one left « à confirmer »', async () => {
    const changed = peopleTeamPlan(world).filter((action) => action.kind === 'employer');
    const special = githubIdOf('override_employer');
    const githubIds = [...new Set(changed.map((action) => action.githubId))].filter((id) => id !== special);
    expect(githubIds).toHaveLength(3);
    const states: Array<{ decisions: string[]; pending: boolean; stage: string[] }> = [];
    for (const githubId of githubIds) {
      const person = await personOf(githubId);
      const { rows: facts } = await sql().query<{ company_facts_pending: boolean }>(
        'SELECT company_facts_pending FROM person_facts WHERE person_id = $1',
        [person?.id],
      );
      const { rows: values } = await sql().query<{ value_norm: string }>(
        `SELECT value_norm FROM person_fact_values WHERE person_id = $1 AND fact_key = 'company_stage'`,
        [person?.id],
      );
      const decisions = (person?.overrides.company_facts ?? []) as Array<{ decision: string }>; // stored entries
      states.push({
        decisions: decisions.map((entry) => entry.decision),
        pending: facts[0]?.company_facts_pending ?? false,
        stage: values.map((row) => row.value_norm),
      });
    }
    expect(states).toEqual([
      { decisions: ['confirm'], pending: false, stage: ['startup'] },
      { decisions: ['clear'], pending: false, stage: ['unknown'] },
      { decisions: [], pending: true, stage: ['startup'] },
    ]);
  });

  it('an address removed by the owner (E21): the row kept with its author, the event email_removed, no address in it', async () => {
    const { rows } = await sql().query<{ person_id: number; role: string }>(
      `SELECT e.person_id, m.role FROM person_emails e JOIN members m ON m.id = e.removed_by WHERE e.removed_at IS NOT NULL`,
    );
    expect(rows.map((row) => row.role)).toEqual(['owner']);
    const { rows: events } = await sql().query<{ detail: unknown; role: string }>(
      `SELECT v.detail, m.role FROM person_events v JOIN members m ON m.id = v.actor
       WHERE v.person_id = $1 AND v.kind = 'email_removed'`,
      [rows[0]?.person_id],
    );
    expect(events).toEqual([{ detail: {}, role: 'owner' }]);
  });

  it('checkInvariants: in the generated world, an address removed by a member who is not an owner of the world is a gap', async () => {
    const memberEmail = world.members.find((member) => member.role === 'member')?.email;
    const { rows } = await sql().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [memberEmail]);
    const memberId = rows[0]?.id;
    const { rows: removed } = await sql().query<{ person_id: number; removed_by: number }>(
      'SELECT person_id, removed_by FROM person_emails WHERE removed_at IS NOT NULL',
    );
    const [row] = removed;
    if (row === undefined || memberId === undefined) throw new Error('a removal and a member are expected');
    const set = (actor: number) =>
      sql().query(
        `UPDATE person_emails SET removed_by = $2 WHERE person_id = $1 AND removed_at IS NOT NULL;
         UPDATE person_events SET actor = $2 WHERE person_id = $1 AND kind = 'email_removed'`
          .replace(/\$1/g, String(row.person_id))
          .replace(/\$2/g, String(actor)),
      );
    await set(memberId);
    try {
      expect(await findInvariantViolations(createDb(db.pool('worker')), { kind: 'generated', world })).toContain(
        `person ${row.person_id}: person_emails: 1 removal(s) by a member who is not an owner`,
      );
    } finally {
      await set(row.removed_by);
    }
  });

  it('the note of the team: written by the owner, edited by a member', async () => {
    const person = await personOf(githubIdOf('notes_labels'));
    const { rows } = await sql().query<{ body: string; role: string }>(
      `SELECT n.body, m.role FROM person_notes n JOIN members m ON m.id = n.updated_by WHERE n.person_id = $1`,
      [person?.id],
    );
    expect(rows).toEqual([{ body: 'Followed up: interested in the paid plan.', role: 'member' }]);
  });

  it('checkInvariants stays green, the removed address and the exclusions included', async () => {
    expect(await findInvariantViolations(createDb(db.pool('worker')), { kind: 'generated', world })).toEqual([]);
  });
});
