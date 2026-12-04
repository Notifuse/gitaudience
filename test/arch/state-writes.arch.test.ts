import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findStateWrites, productionFiles } from '../../scripts/state-writes.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const fixtures = fileURLToPath(new URL('./fixtures/state-writes/', import.meta.url));

async function found(root: string) {
  const writes = await findStateWrites(root, await productionFiles(root));
  return writes.map(({ file, kind, table, column }) => `${file}: ${kind} ${table}.${column}`);
}

describe('writes of the state of a person (model §1.9, fiche 01)', () => {
  it('T01.3 no write of the state columns, person_events, person_facts or (v16) the current projections outside lifecycle/write.ts in the code', async () => {
    const files = await productionFiles(repoRoot);
    expect(files.map((file) => file.slice(repoRoot.length))).toEqual(
      expect.arrayContaining(['packages/db/src/lifecycle/write.ts', 'packages/db/src/enrichment/write.ts']),
    );
    expect(await found(repoRoot)).toEqual([]);
  });

  it('T01.3 the search finds each kind of forbidden write, and accepts the exceptions of the fiche', async () => {
    expect((await found(fixtures)).sort()).toEqual(
      [
        // Drizzle, outside lifecycle.
        'apps/api/src/people/service.ts: update people.enrich_state',
        'apps/api/src/people/service.ts: update people.enrichment_counted',
        'apps/api/src/people/service.ts: update people.overrides',
        'apps/api/src/people/service.ts: update excluded_people.counted',
        'apps/api/src/people/service.ts: update enrichments.review_state',
        'apps/api/src/people/service.ts: insert person_events.*',
        'apps/api/src/people/service.ts: delete person_facts.*',
        'apps/api/src/people/service.ts: update people.?',
        // SQL, outside lifecycle.
        'packages/db/src/people/write.ts: update people.pending_reason',
        'packages/db/src/people/write.ts: insert person_facts.*',
        'packages/db/src/people/write.ts: update enrichments.review_state',
        'packages/db/src/people/write.ts: delete person_events.*',
        // The sync: queue_at in a DO UPDATE, the state in its insertion.
        'packages/db/src/sync/write.ts: conflict-update people.queue_at',
        'packages/db/src/sync/write.ts: insert people.enrich_state',
        'packages/db/src/sync/write.ts: conflict-update people.queue_at',
        'packages/db/src/sync/write.ts: conflict-update people.?',
        // Interpolated table and column, alias, unreadable table.
        'packages/db/src/reports/write.ts: update people.enrich_state',
        'packages/db/src/reports/write.ts: insert person_facts.*',
        'packages/db/src/reports/write.ts: update people.pending_reason',
        'packages/db/src/reports/write.ts: delete person_facts.*',
        'packages/db/src/reports/write.ts: update ?.?',
        // enrichment: an UPDATE of review_state.
        'packages/db/src/enrichment/write.ts: update enrichments.review_state',
        // (v16) The current projections outside lifecycle, and another column of person_emails than the removal.
        'apps/api/src/people/service.ts: insert person_fact_values.*',
        'apps/api/src/people/service.ts: delete person_profile_scores.*',
        'apps/api/src/people/service.ts: update person_emails.removed_at',
        'packages/db/src/people/write.ts: update person_emails.from_github',
        'packages/db/src/people/write.ts: update person_emails.from_github',
        'packages/db/src/people/write.ts: update excluded_people.counted',
        'packages/db/src/people/write.ts: insert person_fact_values.*',
      ].sort(),
    );
  });
});
