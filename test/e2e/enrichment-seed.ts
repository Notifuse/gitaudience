import { enrich, person, runSeed, type Scenario, TAG, token } from './seed-kit.js';

/**
 * The data of the journeys of the screen Enrichissement (fiche 14, console
 * v16 lot 4), written by the factories and the planned writes
 * (`seed-kit.ts`), never by SQL. The calibration and the phase are global
 * to the instance: these scenarios run on stacks of their own
 * (`stack-smoke.sh`, suites `enrichment` and `enrichment-journey`).
 */

const scenarios: Record<string, Scenario> = {
  /** `n` people of the audience, `pending`, their first stars one hour apart (the most recent first). */
  audience: async (db, n = '1') => {
    const logins: string[] = [];
    for (let index = 0; index < Number(n); index += 1) {
      const one = await person(db, `enr-${index}`, {}, index * 60);
      logins.push(one.login);
    }
    return { people: logins.length, first: logins[0] ?? '', tag: TAG };
  },
  /** One person enriched (E6) with the version published now: requalified once a later version is published. */
  enriched: async (db) => {
    const tokenId = await token(db);
    const one = await person(db, 'enr-done');
    await enrich(db, tokenId, one.id);
    return { id: one.id, login: one.login };
  },
};

await runSeed(scenarios);
