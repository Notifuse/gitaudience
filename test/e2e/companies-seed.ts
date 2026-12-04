import type { Executor } from '@gitaudience/db';
import { recomputeCompanies } from '@gitaudience/db/companies/write';
import { ensureDefaultProjectId, makeEnrichment, makeLock, makePayload } from '../factories/index.js';
import { draft, NOW, next, person, runSeed, type Scenario, TAG, token } from './seed-kit.js';

/**
 * The data of the journeys of Entreprises (fiche 17, console v16, T17.17),
 * written by the factories and the planned writes (`seed-kit.ts`), then
 * `recomputeCompanies` (the write of `companies.recompute`), never by SQL.
 * Each scenario writes companies whose names carry the tag of the run: the
 * search finds them, whatever the other journeys wrote.
 */

/** An enrichment `ok` whose snapshot holds the profile `profile` (v16: its score counts, model §2.7). */
async function enrichFor(
  db: Executor,
  tokenId: number,
  personId: number,
  employer: { name: string; domain: string },
  industry: string,
  score: { profile: number; version: number; level: 'high' | 'low' } | null,
): Promise<void> {
  const profileVersions = score === null ? {} : { [String(score.profile)]: score.version };
  const lockId = `00000000-0000-4000-8000-${next().toString(16).padStart(12, '0').slice(-12)}`;
  const lock = await makeLock(db, { personId, tokenId, lockId, profileVersions }, { now: NOW });
  const base = makePayload();
  await makeEnrichment(
    db,
    {
      personId,
      lockId: lock.lockId,
      profileVersions,
      modelDeclared: 'Claude Sonnet',
      payload: makePayload({
        employer: { ...employer, source: 's1' },
        facts: { ...base.facts, industry: { value: industry, source: 's1' } },
        profile_scores:
          score === null ? {} : { [String(score.profile)]: { level: score.level, reason: 'Fits the profile.' } },
      }),
    },
    { now: NOW },
  );
}

const scenarios: Record<string, Scenario> = {
  /**
   * T17.17: « Acme {tag} », two stargazers (the first one scored `high` on
   * the profile given, when one is), and « Solo {tag} », one stargazer of the
   * industry `gaming`; the companies recomputed.
   */
  companies: async (db, profile, version) => {
    const tokenId = await token(db);
    const acme = { name: `Acme ${TAG}`, domain: `acme-${TAG}.example` };
    const solo = { name: `Solo ${TAG}`, domain: `solo-${TAG}.example` };
    const score = profile === undefined ? null : { profile: Number(profile), version: Number(version ?? '1') };
    const ada = await person(db, 'co-ada', { name: `Ada Acme ${TAG}` }, 1);
    const bea = await person(db, 'co-bea', { name: `Bea Acme ${TAG}` }, 2);
    const sol = await person(db, 'co-sol', { name: `Sol Solo ${TAG}` }, 3);
    await enrichFor(db, tokenId, ada.id, acme, 'saas', score === null ? null : { ...score, level: 'high' });
    await enrichFor(db, tokenId, bea.id, acme, 'saas', score === null ? null : { ...score, level: 'low' });
    await enrichFor(db, tokenId, sol.id, solo, 'gaming', null);
    const projectId = await ensureDefaultProjectId(db);
    await db.transaction((tx) => recomputeCompanies(tx, projectId, NOW));
    return { tag: TAG, acme: acme.name, solo: solo.name, best: `Ada Acme ${TAG}` };
  },
  /** « Trouver des clients » without the option `gaming` of `industry` (a `choice` of scope `company`). */
  'draft-no-gaming': async () => {
    const config = draft('draft-full');
    const facts = config.facts.map((fact) =>
      fact.key === 'industry'
        ? { ...fact, options: (fact.options ?? []).filter((option) => option.key !== 'gaming') }
        : fact,
    );
    return { draft: JSON.stringify({ ...config, facts }) };
  },
  /** « Trouver des clients » without the fact `industry` (no profile of the template aims at it). */
  'draft-no-industry': async () => {
    const config = draft('draft-full');
    return { draft: JSON.stringify({ ...config, facts: config.facts.filter((fact) => fact.key !== 'industry') }) };
  },
};

await runSeed(scenarios);
