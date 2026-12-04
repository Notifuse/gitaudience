// T01.3 fixture: enrichment inserts the initial review_state (allowed), never updates it.
declare const tx: unknown;
declare const enrichments: unknown;
declare const locks: unknown;
declare const excludedPeople: unknown;

export async function save(): Promise<void> {
  await tx.insert(enrichments).values({ personId: 1, reviewState: 'ok' });
  await tx.update(locks).set({ status: 'saved' });
  // Allowed in enrichment/write.ts: resetting excluded_people.counted in trim_excess.
  await tx.update(excludedPeople).set({ counted: false });
  // Forbidden: an UPDATE of review_state outside lifecycle.
  await tx.update(enrichments).set({ reviewState: 'hidden' });
}
