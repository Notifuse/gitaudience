// T01.3 fixture: the deletion of all rows by fixtures/write.ts (fiche 23) is not a write of the state.
declare const tx: unknown;
declare const sql: unknown;
declare const personFacts: unknown;
declare const personEmails: unknown;

export async function deleteAll(): Promise<void> {
  await tx.delete(personFacts);
  await tx.delete(personEmails);
  await tx.execute(sql`DELETE FROM person_fact_values`);
  await tx.execute(sql`DELETE FROM person_events`);
}
