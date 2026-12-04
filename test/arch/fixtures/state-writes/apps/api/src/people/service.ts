// T01.3 fixture: Drizzle writes of the person's state outside lifecycle (all forbidden).
declare const tx: unknown;
declare const schema: unknown;
declare const people: unknown;
declare const enrichments: unknown;
declare const personEvents: unknown;
declare const personFacts: unknown;
declare const values: unknown;
declare const personFactValues: unknown;
declare const personProfileScores: unknown;
declare const personEmails: unknown;
declare const excludedPeople: unknown;

export async function forbidden(): Promise<void> {
  await tx.update(people).set({ enrichState: 'done', login: 'x' }).where(1);
  await tx.update(people).set({ enrichmentCounted: true });
  await tx.update(people).set({ overrides: {} });
  await tx.update(excludedPeople).set({ counted: false });
  await tx.update(schema.enrichments).set({ reviewState: 'hidden' });
  await tx.insert(personEvents).values({ kind: 'enriched' });
  await tx.delete(personFacts);
  await tx.update(people).set(values);
  await tx.update(enrichments).set({ reviewedAt: 1 });
  // The current projections: written by lifecycle only; the removal of an email by people/write.ts only.
  await tx.insert(personFactValues).values({ personId: 1 });
  await tx.delete(personProfileScores);
  await tx.update(personEmails).set({ removedAt: 1 });
}
