// T01.3 fixture: lifecycle writes the whole state.
declare const tx: unknown;
declare const people: unknown;
declare const enrichments: unknown;
declare const personEvents: unknown;
declare const personFacts: unknown;
declare const set: unknown;

export async function apply(): Promise<void> {
  await tx.update(people).set({ enrichState: 'done', pendingReason: null, queueAt: 1, currentEnrichmentId: 2 });
  await tx.update(people).set(set);
  await tx.update(enrichments).set({ reviewState: 'hidden' });
  await tx.insert(personEvents).values({ kind: 'enriched' });
  await tx.insert(personFacts).values({ personId: 1 });
  await tx.update(personFacts).set(set);
}
