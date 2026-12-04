// T01.3 fixture: reads of the state are allowed everywhere.
declare const tx: unknown;
declare const sql: unknown;
declare const eq: unknown;
declare const people: unknown;
declare const personFacts: unknown;

export async function reads(): Promise<void> {
  await tx.select({ state: people.enrichState }).from(people).where(eq(people.enrichState, 'pending'));
  await tx.select().from(personFacts).where(eq(personFacts.enrichState, 'done'));
  await tx.execute(sql`SELECT enrich_state, queue_at FROM people JOIN person_facts USING (id) ORDER BY queue_at DESC`);
}
