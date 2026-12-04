import { createDb } from '@gitaudience/db';
import { afterAll, expect, it } from 'vitest';
import { makeMember, makePerson, makeProject, setOverride } from '../factories/index.js';
import { comparableDump } from './db-dump.js';
import { createTestDatabase, type TestDatabase } from './postgres/database.js';

const bases: TestDatabase[] = [];
afterAll(async () => {
  await Promise.all(bases.map((db) => db.drop()));
});
it('T23.7 normalizes the member id inside corrections without losing the identity of their author', async () => {
  const one = await createTestDatabase();
  const two = await createTestDatabase();
  bases.push(one, two);
  await two
    .pool('superuser')
    .query(
      "INSERT INTO members (email, role) VALUES ('temporary@example.test', 'owner'); DELETE FROM members WHERE email = 'temporary@example.test'",
    );
  const seed = async (base: TestDatabase) => {
    const db = createDb(base.pool('worker'));
    const first = await makeMember(db, { email: 'first@example.test' });
    const second = await makeMember(db, { email: 'second@example.test' });
    const person = await makePerson(db, {
      githubId: 123456,
      login: 'same-person',
      firstStarredAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    await setOverride(db, { personId: person.id, actor: first.id, field: 'facts.seniority', entry: { value: 'lead' } });
    return { db, second, person };
  };
  await seed(one);
  const secondBase = await seed(two);
  const firstDump = (await comparableDump(one.pool('api'))).people;
  expect((await comparableDump(two.pool('api'))).people).toEqual(firstDump);
  await setOverride(secondBase.db, {
    personId: secondBase.person.id,
    actor: secondBase.second.id,
    field: 'facts.seniority',
    entry: { value: 'lead' },
  });
  expect((await comparableDump(two.pool('api'))).people).not.toEqual(firstDump);
});

it('T23.7 a reference to a target profile that the base does not hold fails the dump, never `#undefined`', async () => {
  const base = await createTestDatabase();
  bases.push(base);
  const project = await makeProject(createDb(base.pool('worker')));
  const superuser = base.pool('superuser');
  await superuser.query(
    `INSERT INTO people (project_id, github_id, login, first_starred_at, queue_at, overrides)
     VALUES ($1, 7, 'ghost', '2026-01-01', '2026-01-01', '{"profiles.999": {"level": "high", "reason": null, "profile_version": 1, "by": 1, "at": "2026-01-01T00:00:00.000Z"}}')`,
    [project.id],
  );
  await superuser.query(
    `INSERT INTO members (id, email, role) OVERRIDING SYSTEM VALUE VALUES (1, 'a@example.test', 'owner')`,
  );
  await expect(comparableDump(superuser)).rejects.toThrow(/target profile 999/);
  await superuser.query('DELETE FROM people');
  await superuser.query(
    `INSERT INTO people (project_id, github_id, login, first_starred_at, queue_at) VALUES ($1, 7, 'ghost', '2026-01-01', '2026-01-01')`,
    [project.id],
  );
  await superuser.query(
    `INSERT INTO person_events (person_id, at, kind, actor, detail) SELECT id, '2026-01-01', 'overridden', 1, '{"field": "profiles.999"}' FROM people`,
  );
  await expect(comparableDump(superuser)).rejects.toThrow(/target profile 999/);
});
