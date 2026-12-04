import {
  buildPayloadSchema,
  checkCrawlDossier,
  checkPayload,
  dossierBounds,
  type FixtureScenario,
  githubUrlOf,
  isEmptyProfile,
  isGenericCompany,
  jsonBytes,
  type ProfileLeads,
  profileLeadsOf,
  reviewPayload,
  type StoredFactValue,
  sampledForReview,
  UNKNOWN_VALUE,
  urlNorm,
} from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { type AnswerSnapshot, renderDossier, renderPayload } from './agent.js';
import { buildWorld, worldPeople } from './build.js';
import { answerSnapshot, PROFILE_REFS, type ProfileRef, worldSnapshotAt } from './snapshots.js';
import type { World, WorldPerson } from './types.js';

const NOW = new Date('2026-11-18T00:00:00.000Z');
const IDS: Record<ProfileRef, number> = { p1: 11, p2: 12, p3: 13, p4: 14 };

/** Every snapshot the world publishes: at the installation, and after each change of step 8. */
function snapshots(world: World): AnswerSnapshot[] {
  const t = world.timeline;
  return [t.configV1, t.configV2, t.p1V2, t.p3Archived, t.p4Created].map((at) => {
    const snapshot = worldSnapshotAt(world, at);
    if (snapshot === null) throw new Error('no snapshot');
    return answerSnapshot(world, snapshot, IDS);
  });
}

function employerOf(world: World, person: WorldPerson) {
  return person.intent.employer === null ? null : (world.employers[person.intent.employer] ?? null);
}

/**
 * The leads of the profile of a person of the world (#144, #145): its first profile; the generator writes no
 * repository (known only when the account has none) and reads the organisations of every person it serves.
 */
function leadsOf(person: WorldPerson): ProfileLeads {
  return profileLeadsOf({
    login: person.login,
    blog: person.profile.blog,
    company: person.profile.company,
    bio: person.profile.bio,
    orgs: person.profile.orgs,
    orgsReadAt: NOW,
    publicRepos: person.profile.publicRepos,
    repos: [],
    reposReadAt: null,
  });
}

/** The flag of a `flag` answer (#145): the employer of a non-generic `company` left unconfirmed, otherwise the identity. */
function flagOf(person: WorldPerson): string {
  return isGenericCompany(person.profile.company) ? 'identity_uncertain' : 'employer_unconfirmed';
}

function cited(value: StoredFactValue): string[] {
  if ('values' in value) return value.values.map((item) => item.source);
  return 'source' in value ? [value.source] : [];
}

describe('the save answers of the world (T23.26)', () => {
  const sizes: Record<FixtureScenario, number | undefined> = { dev: undefined, demo: 600, perf: 400 };
  for (const scenario of ['dev', 'demo', 'perf'] as const) {
    const world = buildWorld({ scenario, seed: 1, now: NOW, people: sizes[scenario] });
    const people = [...worldPeople(world)];
    const shots = snapshots(world);

    it(`T23.26 ${scenario}: every payload passes buildPayloadSchema of its snapshot, every dossier the schema of the dossier`, () => {
      const wrong: string[] = [];
      let saves = 0;
      for (const person of people) {
        const employer = employerOf(world, person);
        for (const answer of person.agent) {
          if (answer.kind !== 'save') continue;
          saves += 1;
          const dossier = renderDossier(person, employer, answer);
          const checked = checkCrawlDossier(dossier, {
            githubUrl: githubUrlOf(person.login),
            webSearch: false,
            lockId: '00000000-0000-4000-8000-000000000000',
          });
          if (!checked.success) wrong.push(`${person.login} dossier: ${JSON.stringify(checked.issues)}`);
          expect(jsonBytes(dossier)).toBeLessThanOrEqual(dossierBounds.bytesMax);
          expect(dossier.pages_attempted.length).toBeLessThanOrEqual(5);
          expect(dossier.sources.length).toBeLessThanOrEqual(8);
          expect(dossier.sources.map((source) => source.source_id)).toEqual(
            dossier.sources.map((_, index) => `s${index + 1}`),
          );
          const norms = dossier.sources.map((source) => urlNorm(source.url));
          expect(new Set(norms).size).toBe(norms.length);
          const visited = new Set(dossier.pages_visited.map(urlNorm));
          expect(dossier.sources.every((source) => source.kind === 'page' && visited.has(urlNorm(source.url)))).toBe(
            true,
          );
          for (const snapshot of shots) {
            const payload = renderPayload(person, employer, answer, snapshot);
            const schema = buildPayloadSchema(
              { facts: snapshot.facts },
              snapshot.profiles.map((profile) => ({ id: profile.id, focus: profile.focus })),
            );
            const result = checkPayload(payload, schema, dossier);
            if (!result.success) wrong.push(`${person.login} payload: ${JSON.stringify(result.issues)}`);
          }
        }
      }
      expect(wrong).toEqual([]);
      expect(saves).toBeGreaterThan(people.length / 2);
    }, 30_000); // Every save of a whole world against every snapshot: seconds when the machine is busy.

    it(`T23.26 ${scenario}: every value asserted cites a source whose notes are not empty (but the answer built for evidence_not_admissible), no company fact without an employer (but the answer built for company_fact_without_employer)`, () => {
      const wrong: string[] = [];
      const seen = { evidence: 0, company: 0 };
      for (const person of people) {
        const employer = employerOf(world, person);
        for (const answer of person.agent) {
          if (answer.kind !== 'save') continue;
          const dossier = renderDossier(person, employer, answer);
          const notes = new Map(dossier.sources.map((source) => [source.source_id, source.notes.trim()]));
          for (const snapshot of shots) {
            const payload = renderPayload(person, employer, answer, snapshot);
            const sources = Object.values(payload.facts).flatMap(cited);
            if (payload.employer !== UNKNOWN_VALUE) sources.push(payload.employer.source);
            const empty = sources.filter((source) => (notes.get(source) ?? '') === '');
            if (empty.length > 0 !== (answer.motive === 'evidence_not_admissible'))
              wrong.push(`${person.login}: ${empty.length} empty source(s) cited, motive ${answer.motive}`);
            const companyAsserted = snapshot.facts.filter((fact) => {
              const value = payload.facts[fact.key];
              return fact.scope === 'company' && value !== undefined && cited(value).length > 0;
            });
            if (
              payload.employer === UNKNOWN_VALUE &&
              companyAsserted.length > 0 !== (answer.motive === 'company_fact_without_employer')
            )
              wrong.push(`${person.login}: ${companyAsserted.length} company fact(s) without employer`);
            if (answer.motive === 'evidence_not_admissible') seen.evidence += 1;
            if (answer.motive === 'company_fact_without_employer') seen.company += 1;
            // Neither sensitive_text nor search_snippet_evidence (fiche 23): the server checks find only what the answer built.
            const review = reviewPayload(payload, dossier, {
              lockId: '00000000-0000-4000-8000-000000000000',
              phase: 'calibration',
              facts: snapshot.facts,
              profileLeads: leadsOf(person),
            });
            for (const code of (review.serverReview ?? '').split(',').filter(Boolean)) {
              if (code === 'sensitive_text' || code === 'search_snippet_evidence')
                wrong.push(`${person.login}: ${code}`);
            }
          }
        }
      }
      expect(wrong).toEqual([]);
      if (scenario !== 'perf') expect(seen.evidence * seen.company).toBeGreaterThan(0);
    });

    it(`T23.26 ${scenario}: every answer of a person with a declared site or a non-generic company reads a page, but the answer built for insufficient_research (#144), which reads none and asserts nothing`, () => {
      const wrong: string[] = [];
      let built = 0;
      for (const person of people) {
        const employer = employerOf(world, person);
        const leads = leadsOf(person);
        for (const answer of person.agent) {
          if (answer.kind !== 'save') continue;
          const dossier = renderDossier(person, employer, answer);
          const reads = dossier.pages_visited.length > 0;
          if (answer.motive === 'insufficient_research') {
            built += 1;
            if (reads || dossier.sources.length > 0 || !(leads.website || leads.company))
              wrong.push(`${person.login}: the answer built for insufficient_research reads a page or has no lead`);
          } else if ((leads.website || leads.company) && !reads) {
            wrong.push(`${person.login}: no page read for a profile with a lead`);
          }
        }
      }
      expect(wrong).toEqual([]);
      if (scenario !== 'perf') expect(built).toBeGreaterThan(0);
    });

    it(`T23.26 ${scenario}: reviewPayload gives each answer its exact motives of review (a lock out of the draw of 2 %)`, () => {
      const lockId = '00000000-0000-4000-8000-000000000001';
      expect(sampledForReview(lockId)).toBe(false);
      const expected: Record<string, { agentReview: string | null; serverReview: string | null }> = {
        none: { agentReview: null, serverReview: null },
        low_confidence: { agentReview: 'low_confidence', serverReview: null },
        flag: { agentReview: 'flag:identity_uncertain', serverReview: null },
        evidence_not_admissible: { agentReview: null, serverReview: 'evidence_not_admissible' },
        company_fact_without_employer: { agentReview: null, serverReview: 'company_fact_without_employer' },
        insufficient_research: { agentReview: null, serverReview: 'insufficient_research' },
        // #145: the answer built for a profile without any lead, whose low confidence and flag sparse_profile are ignored.
        empty_profile: { agentReview: null, serverReview: null },
        // #148: the answer built for a company account whose website names its founder.
        company_account: { agentReview: 'flag:company_account', serverReview: null },
      };
      const wrong: string[] = [];
      const flags = new Set<string>();
      for (const person of people) {
        const employer = employerOf(world, person);
        for (const answer of person.agent) {
          if (answer.kind !== 'save') continue;
          const dossier = renderDossier(person, employer, answer);
          for (const snapshot of shots) {
            const payload = renderPayload(person, employer, answer, snapshot);
            for (const phase of ['calibration', 'open'] as const) {
              const review = reviewPayload(payload, dossier, {
                lockId,
                phase,
                facts: snapshot.facts,
                profileLeads: leadsOf(person),
              });
              const wanted =
                answer.motive === 'flag'
                  ? { agentReview: `flag:${flagOf(person)}`, serverReview: null }
                  : expected[answer.motive ?? 'none'];
              if (answer.motive === 'flag') flags.add(flagOf(person));
              const state = answer.motive === null || answer.motive === 'empty_profile' ? 'ok' : 'to_review';
              if (
                review.agentReview !== wanted?.agentReview ||
                review.serverReview !== wanted?.serverReview ||
                review.reviewState !== state
              )
                wrong.push(`${person.login} ${answer.motive}: ${JSON.stringify(review)}`);
            }
          }
        }
      }
      expect(wrong).toEqual([]);
      // #145: the two flags of the decider are seen in the world (the cases of review_flag, then the draws).
      if (scenario === 'dev') expect([...flags].sort()).toEqual(['employer_unconfirmed', 'identity_uncertain']);
    });

    it(`T23.26 ${scenario}: a low_confidence answer only for a profile with a lead; the answer built for a profile without any lead (#145) asserts a low profile score with a low confidence and sparse_profile, and goes to no review`, () => {
      const wrong: string[] = [];
      let built = 0;
      for (const person of people) {
        const employer = employerOf(world, person);
        const empty = isEmptyProfile(leadsOf(person));
        for (const answer of person.agent) {
          if (answer.kind !== 'save') continue;
          if (answer.motive === 'low_confidence' && empty)
            wrong.push(`${person.login}: low_confidence on an empty profile`);
          if (answer.motive !== 'empty_profile') continue;
          built += 1;
          if (!empty) wrong.push(`${person.login}: the answer built for an empty profile has a lead`);
          if (person.profile.followers < 1) wrong.push(`${person.login}: an empty profile without follower is suspect`);
          const dossier = renderDossier(person, employer, answer);
          if (dossier.pages_attempted.length > 0 || dossier.sources.length > 0 || dossier.searches.length > 0)
            wrong.push(`${person.login}: the answer built for an empty profile reads or searches`);
          for (const snapshot of shots) {
            const payload = renderPayload(person, employer, answer, snapshot);
            const levels = Object.values(payload.profile_scores).map((score) => score.level);
            if (payload.confidence !== 'low' || payload.flags.join() !== 'sparse_profile')
              wrong.push(`${person.login}: ${payload.confidence} ${payload.flags.join()}`);
            if (snapshot.profiles.length > 0 && !levels.includes('low'))
              wrong.push(`${person.login}: no profile score asserted`);
          }
        }
      }
      expect(wrong).toEqual([]);
      if (scenario !== 'perf') expect(built).toBe(1);
    });

    it(`T23.26 T23.3 ${scenario}: the answer built for a company account (#148) reads the page of the company that names its founder, asserts the company as employer from it, flags company_account and goes to review; neither its notes nor its summary name the person or the login`, () => {
      const wrong: string[] = [];
      let built = 0;
      for (const person of people) {
        const employer = employerOf(world, person);
        for (const answer of person.agent) {
          if (answer.kind !== 'save' || answer.motive !== 'company_account') continue;
          built += 1;
          if (employer === null) {
            wrong.push(`${person.login}: a company account without an employer`);
            continue;
          }
          if (person.profile.name !== employer.name || person.profile.company !== employer.name)
            wrong.push(`${person.login}: the profile does not carry the name of the company`);
          const dossier = renderDossier(person, employer, answer);
          const notes = dossier.sources.map((source) => source.notes).join('\n');
          if (!notes.includes('- names the founder of the company as "Founder".'))
            wrong.push(`${person.login}: no page names the founder`);
          if (dossier.emails.length > 0 || dossier.public_accounts.length > 0)
            wrong.push(`${person.login}: an address or an account kept`);
          const names = [person.login, person.profile.name ?? ''].map((name) => name.toLowerCase());
          for (const snapshot of shots) {
            const payload = renderPayload(person, employer, answer, snapshot);
            const texts = [notes, payload.summary].map((text) => text.toLowerCase());
            if (names.some((name) => texts.some((text) => text.includes(name))))
              wrong.push(`${person.login}: a text names the person`);
            const asserted = payload.employer;
            if (asserted === UNKNOWN_VALUE || asserted.name !== employer.name)
              wrong.push(`${person.login}: the company is not the employer`);
            else if (!dossier.sources.some((source) => source.source_id === asserted.source))
              wrong.push(`${person.login}: the employer cites no source`);
            if (payload.flags.join() !== 'company_account' || !payload.summary.startsWith('Company account'))
              wrong.push(`${person.login}: ${payload.flags.join()} ${payload.summary}`);
            const review = reviewPayload(payload, dossier, {
              lockId: '00000000-0000-4000-8000-000000000001',
              phase: 'open',
              facts: snapshot.facts,
              profileLeads: leadsOf(person),
            });
            if (
              review.reviewState !== 'to_review' ||
              review.agentReview !== 'flag:company_account' ||
              review.serverReview !== null
            )
              wrong.push(`${person.login}: ${JSON.stringify(review)}`);
          }
        }
      }
      expect(wrong).toEqual([]);
      if (scenario !== 'perf') expect(built).toBe(1);
    });

    it(`T23.26 ${scenario}: the searches of a dossier: none, but one on the name of a non-generic company without a declared site (#145)`, () => {
      const wrong: string[] = [];
      let searched = 0;
      for (const person of people) {
        const employer = employerOf(world, person);
        const leads = leadsOf(person);
        for (const answer of person.agent) {
          if (answer.kind !== 'save') continue;
          const { searches } = renderDossier(person, employer, answer);
          const wanted =
            leads.company && !leads.website
              ? [{ query: `"${(person.profile.company ?? '').replace(/^@/, '')}" company`, used: false }]
              : [];
          if (JSON.stringify(searches) !== JSON.stringify(wanted))
            wrong.push(`${person.login}: ${JSON.stringify(searches)}`);
          searched += searches.length;
        }
      }
      expect(wrong).toEqual([]);
      if (scenario !== 'perf') expect(searched).toBeGreaterThan(0);
    });

    it(`T23.26 ${scenario}: a low_confidence answer of a person the world knows nothing about still asserts a fact, so it stays to review (#136)`, () => {
      const lockId = '00000000-0000-4000-8000-000000000001';
      const [base] = people;
      if (base === undefined) throw new Error('no person');
      const blank: WorldPerson = {
        ...base,
        intent: { ...base.intent, seniority: 'unknown', employment: 'unknown', employer: null },
        truth: {
          ...base.truth,
          roles: [],
          headline: UNKNOWN_VALUE,
          bools: {
            decision_maker: 'unknown',
            expressed_need: 'unknown',
            blog_or_talks: 'unknown',
            active_oss_contributor: 'unknown',
          },
        },
      };
      for (const motive of ['low_confidence', null] as const) {
        const answer = { kind: 'save', motive, model: 'claude-sonnet' } as const;
        const dossier = renderDossier(blank, null, answer);
        for (const snapshot of shots) {
          const payload = renderPayload(blank, null, answer, snapshot);
          const review = reviewPayload(payload, dossier, {
            lockId,
            phase: 'open',
            facts: snapshot.facts,
            profileLeads: leadsOf(blank),
          });
          expect(review).toEqual(
            motive === null
              ? { reviewState: 'ok', serverReview: null, agentReview: null }
              : { reviewState: 'to_review', serverReview: null, agentReview: 'low_confidence' },
          );
        }
      }
    });

    it(`T23.26 ${scenario}: a score is unknown if and only if no reference of its focus is known, otherwise the rule of the fiche; a reason of 200 characters at most for high and medium`, () => {
      const wrong: string[] = [];
      const levels = new Map<string, Set<string>>();
      for (const person of people) {
        const employer = employerOf(world, person);
        for (const answer of person.agent) {
          if (answer.kind !== 'save') continue;
          for (const snapshot of shots) {
            const payload = renderPayload(person, employer, answer, snapshot);
            const byKey = new Map(snapshot.facts.map((fact) => [fact.key, fact]));
            for (const profile of snapshot.profiles) {
              // #145: the answer built for a profile without any lead asserts a low score without any fact.
              if (answer.motive === 'empty_profile') continue;
              const score = payload.profile_scores[String(profile.id)];
              if (score === undefined) {
                wrong.push(`${person.login}: no score for ${profile.id}`);
                continue;
              }
              let known = 0;
              let satisfied = 0;
              for (const ref of profile.focus) {
                const value = payload.facts[ref.fact_key];
                if (value === undefined || cited(value).length === 0) continue;
                known += 1;
                const type = byKey.get(ref.fact_key)?.type;
                if (ref.option_key !== undefined) {
                  const keys =
                    'values' in value ? value.values.map((item) => ('key' in item ? item.key : '')) : [value.value];
                  if (keys.includes(ref.option_key)) satisfied += 1;
                } else if (type === 'bool') {
                  if ('value' in value && value.value === true) satisfied += 1;
                } else satisfied += 1;
              }
              const expected = known === 0 ? 'unknown' : satisfied >= 2 ? 'high' : satisfied === 1 ? 'medium' : 'low';
              if (score.level !== expected)
                wrong.push(`${person.login} ${profile.id}: ${score.level}, the rule gives ${expected}`);
              if (
                (score.level === 'high' || score.level === 'medium') &&
                (score.reason === undefined || score.reason.length > 200)
              )
                wrong.push(`${person.login} ${profile.id}: reason`);
              const seen = levels.get(String(profile.id)) ?? new Set<string>();
              seen.add(score.level);
              levels.set(String(profile.id), seen);
            }
            // Exactly the profiles of the snapshot, and the facts of its configuration.
            expect(Object.keys(payload.profile_scores).sort()).toEqual(
              snapshot.profiles.map((p) => String(p.id)).sort(),
            );
            expect(Object.keys(payload.facts).sort()).toEqual(snapshot.facts.map((fact) => fact.key).sort());
          }
        }
      }
      expect(wrong).toEqual([]);
      if (scenario === 'dev') {
        // Each level of each profile exists among the answers of the world (P4 in its reserved cases, #107).
        for (const ref of PROFILE_REFS) {
          expect([...(levels.get(String(IDS[ref])) ?? [])].sort(), ref).toEqual(['high', 'low', 'medium', 'unknown']);
        }
      }
    });
  }
});
