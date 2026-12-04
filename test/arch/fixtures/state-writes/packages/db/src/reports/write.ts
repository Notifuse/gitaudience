// T01.3 fixture: writes hidden behind interpolations, aliases and unreadable tables (all forbidden).
declare const tx: unknown;
declare const sql: unknown;
declare const people: unknown;
declare const personFacts: unknown;
declare const schema: unknown;
declare function pick(): unknown;

const t = people;

export async function hidden(): Promise<void> {
  await tx.execute(sql`UPDATE ${people} SET ${people.enrichState} = 'done' WHERE id = 1`);
  await tx.execute(sql`INSERT INTO ${schema.personFacts} (person_id) VALUES (1)`);
  await tx.update(t).set({ pendingReason: 'relaunch' });
  await tx.delete(personFacts);
  await tx.update(pick()).set({ login: 'x' });
}
