import { UNKNOWN_VALUE } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { defaultDistributions } from '../scenarios/defaults.js';
import { DEMO_SAMPLE, demoCompare, demoRepo } from '../scenarios/demo.js';
import { projectFixtureStars } from '../star-projection.js';
import { BOOL_FACTS, HEADLINES, renderPayload } from './agent.js';
import { buildWorld, worldPeople } from './build.js';
import { worldConfigV1, worldConfigV2 } from './config.js';
import { specialCases } from './plan.js';
import { answerSnapshot, type ProfileRef, worldSnapshotAt } from './snapshots.js';
import { peopleTeamPlan } from './team.js';

const NOW = new Date('2026-11-18T00:00:00.000Z');
const PROFILE_IDS: Record<ProfileRef, number> = { p1: 1, p2: 2, p3: 3, p4: 4 };

function sharesFromWeights(weights: readonly (readonly [string, number])[]): Map<string, number> {
  const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
  return new Map(weights.map(([key, weight]) => [key, weight / total]));
}

describe('demo scenario distributions and states (T23.4, T23.5)', () => {
  const world = buildWorld({ scenario: 'demo', seed: 1, now: NOW });
  const people = [...worldPeople(world)];
  const projection = projectFixtureStars(world);

  // Representative "done" people: first answer is an accepted save without review motive (same population served by step 6).
  const donePeople = people.filter((person) => {
    const first = person.agent[0];
    return first?.kind === 'save' && first.motive === null && person.goneAt === null;
  });

  const v1Shot = worldSnapshotAt(world, world.timeline.configV1);
  if (v1Shot === null) throw new Error('missing v1 snapshot');
  const v1AnswerSnapshot = answerSnapshot(world, v1Shot, PROFILE_IDS);

  const v2Shot = worldSnapshotAt(world, NOW);
  if (v2Shot === null) throw new Error('missing v2 snapshot');
  const v2AnswerSnapshot = answerSnapshot(world, v2Shot, PROFILE_IDS);

  it('T23.4 single project n8n, sample size and public total, star curve and overlap shares', () => {
    expect(world.projects).toHaveLength(1);
    const project = world.projects[0];
    expect(project?.slug).toBe('n8n');
    expect(project?.ownRepo.fullName).toBe(demoRepo.fullName);
    expect(project?.ownRepo.stargazerCountApi).toBe(demoRepo.stargazerCount);
    expect(world.meta.sample).toEqual({ size: DEMO_SAMPLE, total: demoRepo.stargazerCount });

    // Active stars on demo.repo equal demo.sample (5,000) exactly;
    // the sample curve multiplied by the weight (total / size) ends at the public total within 1 %.
    const activeStars = projection.repos[0]?.active.size ?? 0;
    const scale = demoRepo.stargazerCount / DEMO_SAMPLE;
    expect(activeStars).toBe(DEMO_SAMPLE);
    const extrapolatedTotal = activeStars * scale;
    expect(Math.abs(extrapolatedTotal - demoRepo.stargazerCount) / demoRepo.stargazerCount).toBeLessThanOrEqual(0.01);

    // Overlap shares of demo.compare within ±2 percentage points on read starred lists;
    // extrapolated compare share (overlap * public_total / compare_stargazers) < 100 % for each compare repo.
    const readLists = people.filter(
      (person) =>
        person.goneAt === null && (person.starredList.state === 'complete' || person.starredList.state === 'capped'),
    );
    expect(readLists.length).toBeGreaterThan(4000);
    for (const spec of demoCompare) {
      const repo = spec.repo;
      if (!('fullName' in repo)) continue;
      const count = readLists.filter((person) =>
        person.starredList.stars.some((star) => star.repoGithubId === repo.githubId),
      ).length;
      const observed = count / readLists.length;
      expect(Math.abs(observed - spec.share), `${repo.fullName} overlap`).toBeLessThanOrEqual(0.02);
      const extrapolatedCompareShare = (observed * demoRepo.stargazerCount) / repo.stargazerCount;
      expect(extrapolatedCompareShare, `${repo.fullName} extrapolated share < 100%`).toBeLessThan(1);
    }
  });

  it('T23.4 person and company fact distributions within ±2 points, single value per employer, companies of 3..30 done people, profile score brackets', () => {
    const checkDist = (
      label: string,
      expectedWeights: readonly (readonly [string, number])[],
      observedKeys: readonly string[],
      tolerance = 0.02,
    ) => {
      const expected = sharesFromWeights(expectedWeights);
      const counts = new Map<string, number>();
      for (const key of observedKeys) counts.set(key, (counts.get(key) ?? 0) + 1);
      for (const [key, share] of expected) {
        const actual = (counts.get(key) ?? 0) / observedKeys.length;
        expect(
          Math.abs(actual - share),
          `${label}:${key} got ${(actual * 100).toFixed(2)}% vs ${(share * 100).toFixed(2)}%`,
        ).toBeLessThanOrEqual(tolerance);
      }
    };

    // Person facts on done people: first role, seniority, employment, bool facts.
    const donePayloadsV1 = donePeople.map((person) => {
      const employer = person.intent.employer === null ? null : (world.employers[person.intent.employer] ?? null);
      const answer = person.agent[0];
      if (answer === undefined || answer.kind !== 'save') throw new Error('expected save');
      return {
        person,
        employer,
        v1: renderPayload(person, employer, answer, v1AnswerSnapshot),
        v2: renderPayload(person, employer, answer, v2AnswerSnapshot),
      };
    });

    checkDist(
      'roles(first)',
      defaultDistributions.role,
      donePayloadsV1.map(({ v1 }) => {
        const f = v1.facts.roles;
        if (f !== undefined && 'values' in f && f.values[0] !== undefined && 'key' in f.values[0])
          return f.values[0].key;
        return UNKNOWN_VALUE;
      }),
    );
    checkDist(
      'seniority',
      defaultDistributions.seniority,
      donePayloadsV1.map(({ v1 }) => {
        const f = v1.facts.seniority;
        return f !== undefined && 'value' in f && typeof f.value === 'string' ? f.value : UNKNOWN_VALUE;
      }),
    );
    checkDist(
      'employment',
      defaultDistributions.employment,
      donePayloadsV1.map(({ v1 }) => {
        const f = v1.facts.employment;
        return f !== undefined && 'value' in f && typeof f.value === 'string' ? f.value : UNKNOWN_VALUE;
      }),
    );

    const boolExpected: readonly (readonly [string, number])[] = [
      ['true', 20],
      ['false', 40],
      [UNKNOWN_VALUE, 40],
    ];
    for (const key of BOOL_FACTS) {
      checkDist(
        `bool:${key}`,
        boolExpected,
        donePayloadsV1.map(({ v1, v2 }) => {
          const source = key === 'active_oss_contributor' ? v2.facts[key] : v1.facts[key];
          if (source === undefined || !('value' in source)) return UNKNOWN_VALUE;
          return String(source.value);
        }),
      );
    }
    const headlineSet = new Set<string>(HEADLINES);
    checkDist(
      'headline',
      [
        ['known', 60],
        [UNKNOWN_VALUE, 40],
      ],
      donePayloadsV1.map(({ v1 }) => {
        const source = v1.facts.headline;
        if (source === undefined || !('value' in source) || source.value === UNKNOWN_VALUE) return UNKNOWN_VALUE;
        expect(typeof source.value === 'string' && headlineSet.has(source.value)).toBe(true);
        return 'known';
      }),
    );

    // Country distribution on people with a location.
    const located = people.filter((person) => person.intent.countryCode !== null);
    const listedCountries = new Set(defaultDistributions.country.map(([key]) => key));
    checkDist(
      'country',
      defaultDistributions.country,
      located.map((person) => {
        const code = person.intent.countryCode ?? '';
        return listedCountries.has(code) ? code : 'other';
      }),
    );

    // Company facts on done people with an employer (has_public_api from v1).
    const withEmployer = donePayloadsV1.filter((entry) => entry.employer !== null);
    checkDist(
      'company_size',
      defaultDistributions.employerSize,
      withEmployer.map(({ v1 }) => {
        const f = v1.facts.company_size;
        return f !== undefined && 'value' in f && typeof f.value === 'string' ? f.value : UNKNOWN_VALUE;
      }),
    );
    checkDist(
      'industry',
      defaultDistributions.industry,
      withEmployer.map(({ v1 }) => {
        const f = v1.facts.industry;
        return f !== undefined && 'value' in f && typeof f.value === 'string' ? f.value : UNKNOWN_VALUE;
      }),
    );
    checkDist(
      'company_stage',
      [
        ['startup', 40],
        ['scaleup', 30],
        ['established', 20],
        [UNKNOWN_VALUE, 10],
      ],
      withEmployer.map(({ v1 }) => {
        const f = v1.facts.company_stage;
        return f !== undefined && 'value' in f && typeof f.value === 'string' ? f.value : UNKNOWN_VALUE;
      }),
    );
    checkDist(
      'self_hosted',
      [
        ['true', 30],
        ['false', 40],
        [UNKNOWN_VALUE, 30],
      ],
      withEmployer.map(({ v1 }) => {
        const f = v1.facts.self_hosted;
        return f !== undefined && 'value' in f ? String(f.value) : UNKNOWN_VALUE;
      }),
    );
    checkDist(
      'has_public_api',
      [
        ['true', 25],
        ['false', 45],
        [UNKNOWN_VALUE, 30],
      ],
      withEmployer.map(({ v1 }) => {
        const f = v1.facts.has_public_api;
        return f !== undefined && 'value' in f ? String(f.value) : UNKNOWN_VALUE;
      }),
    );
    const competitorKnown =
      withEmployer.filter(({ v1 }) => v1.facts.competitor_tool !== undefined && 'values' in v1.facts.competitor_tool)
        .length / withEmployer.length;
    expect(Math.abs(competitorKnown - 0.45)).toBeLessThanOrEqual(0.02);
    const mainProductKnown =
      withEmployer.filter(
        ({ v1 }) =>
          v1.facts.main_product !== undefined &&
          'value' in v1.facts.main_product &&
          v1.facts.main_product.value !== UNKNOWN_VALUE,
      ).length / withEmployer.length;
    expect(Math.abs(mainProductKnown - 0.6)).toBeLessThanOrEqual(0.02);

    // Single value per company for choice, bool and text facts drawn per employer (#86).
    const byEmployer = new Map<number, Set<string>>();
    const companyPeopleCount = new Map<number, number>();
    for (const { employer, v1 } of withEmployer) {
      if (employer === null) continue;
      companyPeopleCount.set(employer.index, (companyPeopleCount.get(employer.index) ?? 0) + 1);
      const signature = JSON.stringify([
        v1.facts.company_size,
        v1.facts.industry,
        v1.facts.company_stage,
        v1.facts.self_hosted,
        v1.facts.main_product,
        v1.facts.has_public_api,
      ]);
      const seen = byEmployer.get(employer.index) ?? new Set<string>();
      seen.add(signature);
      byEmployer.set(employer.index, seen);
    }
    for (const [empIdx, signatures] of byEmployer) {
      expect(signatures.size, `employer ${empIdx} single value per company fact`).toBe(1);
    }

    // Number of companies with 3 to 30 done people in the bracket fixed at step 7 (#82).
    const companies3to30 = [...companyPeopleCount.values()].filter((n) => n >= 3 && n <= 30).length;
    expect(companies3to30).toBeGreaterThanOrEqual(250);
    expect(companies3to30).toBeLessThanOrEqual(450);

    // Active profile score distributions (P1, P2, P4 on v2 snapshot) within fixed brackets (#107).
    const scoreShares = (profileId: number) => {
      const counts = { high: 0, medium: 0, low: 0, unknown: 0 };
      for (const { v2 } of donePayloadsV1) {
        const level = v2.profile_scores[String(profileId)]?.level;
        if (level !== undefined) counts[level] += 1;
      }
      const total = donePayloadsV1.length;
      return {
        high: counts.high / total,
        medium: counts.medium / total,
        low: counts.low / total,
        unknown: counts.unknown / total,
      };
    };
    const p1 = scoreShares(PROFILE_IDS.p1);
    const p2 = scoreShares(PROFILE_IDS.p2);
    const p4 = scoreShares(PROFILE_IDS.p4);
    expect(p1.high).toBeGreaterThan(0.1);
    expect(p1.high).toBeLessThan(0.35);
    expect(p1.medium).toBeGreaterThan(0.25);
    expect(p1.medium).toBeLessThan(0.55);
    expect(p1.low).toBeGreaterThan(0.25);
    expect(p1.low).toBeLessThan(0.55);
    expect(p1.unknown).toBeGreaterThan(0.01);
    expect(p1.unknown).toBeLessThan(0.15);

    expect(p2.high).toBeGreaterThan(0.05);
    expect(p2.high).toBeLessThan(0.25);
    expect(p2.medium).toBeGreaterThan(0.2);
    expect(p2.medium).toBeLessThan(0.5);
    expect(p2.low).toBeGreaterThan(0.35);
    expect(p2.low).toBeLessThan(0.65);
    expect(p2.unknown).toBeGreaterThan(0.01);
    expect(p2.unknown).toBeLessThan(0.15);

    expect(p4.high).toBeGreaterThan(0.01);
    expect(p4.high).toBeLessThan(0.15);
    expect(p4.medium).toBeGreaterThan(0.15);
    expect(p4.medium).toBeLessThan(0.45);
    expect(p4.low).toBeGreaterThan(0.35);
    expect(p4.low).toBeLessThan(0.7);
    expect(p4.unknown).toBeGreaterThan(0.05);
    expect(p4.unknown).toBeLessThan(0.35);
  });

  it('T23.5 demo full covers every state and edge case of fiche 23 and has no incomplete own_repo pass', () => {
    // No incomplete own_repo pass in demo.
    expect(world.syncIncidents).toEqual([]);
    expect(projection.repos.every((repo) => repo.lastStatus === 'complete')).toBe(true);

    // Every special case of the plan exists once.
    const specials = new Set(people.map((person) => person.intent.special).filter((s): s is string => s !== null));
    for (const specialCase of specialCases) {
      expect(specials.has(specialCase), `missing special case ${specialCase}`).toBe(true);
    }

    // Every fact type in v1 + v2 has both a known value and an unknown value among done payloads,
    // including the fact removed in v2 (has_public_api) and the fact added in v2 (active_oss_contributor -> not_searched in v1).
    expect(worldConfigV1.facts.some((f) => f.key === 'has_public_api')).toBe(true);
    expect(worldConfigV2.facts.some((f) => f.key === 'has_public_api')).toBe(false);
    expect(worldConfigV1.facts.some((f) => f.key === 'active_oss_contributor')).toBe(false);
    expect(worldConfigV2.facts.some((f) => f.key === 'active_oss_contributor')).toBe(true);

    const seenKnownTypes = new Set<string>();
    const seenUnknownTypes = new Set<string>();
    for (const person of donePeople.slice(0, 500)) {
      const employer = person.intent.employer === null ? null : (world.employers[person.intent.employer] ?? null);
      const answer = person.agent[0];
      if (answer === undefined || answer.kind !== 'save') continue;
      const payload = renderPayload(person, employer, answer, v1AnswerSnapshot);
      for (const fact of worldConfigV1.facts) {
        const value = payload.facts[fact.key];
        const isUnknown = value === undefined || ('value' in value && value.value === UNKNOWN_VALUE);
        if (isUnknown) seenUnknownTypes.add(fact.type);
        else seenKnownTypes.add(fact.type);
      }
    }
    for (const factType of ['choice', 'multi', 'bool', 'text', 'list']) {
      expect(seenKnownTypes.has(factType), `known fact type ${factType}`).toBe(true);
      expect(seenUnknownTypes.has(factType), `unknown fact type ${factType}`).toBe(true);
    }

    // Team plan covers: person fact override, company fact override, 3 employer change outcomes (confirm, clear, pending),
    // profile overrides, email removal, exclusions, suspect overrides, notes, relaunches, review decisions, requalify.
    const plan = peopleTeamPlan(world);
    const kinds = new Set(plan.map((action) => action.kind));
    for (const kind of [
      'suspect',
      'exclude',
      'employer',
      'fact',
      'fact_removed',
      'profile',
      'decision',
      'email_removed',
      'note',
      'validate',
      'hide',
      'relaunch',
      'requalify',
    ] as const) {
      expect(kinds.has(kind), `team plan missing ${kind}`).toBe(true);
    }
    const decisions = new Set(plan.filter((action) => action.kind === 'decision').map((action) => action.decision));
    expect(decisions).toEqual(new Set(['confirm', 'clear']));
    expect(specials.has('employer_change_pending')).toBe(true);

    // Every email case exists: public only, crawler only, both, many, truncated, removed.
    expect(people.some((p) => p.profile.email !== null && p.truth.emails.length === 0)).toBe(true);
    expect(
      people.some((p) => p.intent.special === 'agent_email' && p.profile.email === null && p.truth.emails.length === 1),
    ).toBe(true);
    expect(
      people.some((p) => p.intent.special === 'email_both' && p.profile.email !== null && p.truth.emails.length === 1),
    ).toBe(true);
    expect(people.some((p) => p.intent.special === 'email_many' && p.truth.emails.length === 3)).toBe(true);
    expect(
      people.some(
        (p) => p.intent.special === 'email_truncated' && p.truth.emailsTruncated && p.truth.emails.length === 10,
      ),
    ).toBe(true);
    expect(people.some((p) => p.intent.special === 'email_removed')).toBe(true);

    // Every level (high, medium, low, unknown) exists for each active profile (P1, P2, P4), plus P3 archived at step 8.
    for (const ref of ['p1', 'p2', 'p4'] as const) {
      const levels = new Set<string>();
      for (const person of donePeople) {
        const employer = person.intent.employer === null ? null : (world.employers[person.intent.employer] ?? null);
        const answer = person.agent[0];
        if (answer === undefined || answer.kind !== 'save') continue;
        const score = renderPayload(person, employer, answer, v2AnswerSnapshot).profile_scores[
          String(PROFILE_IDS[ref])
        ];
        if (score !== undefined) levels.add(score.level);
      }
      expect(levels, `levels of ${ref}`).toEqual(new Set(['high', 'medium', 'low', 'unknown']));
    }
    expect(worldSnapshotAt(world, world.timeline.configV1)?.profiles.some((p) => p.ref === 'p3')).toBe(true);
    expect(worldSnapshotAt(world, NOW)?.profiles.some((p) => p.ref === 'p3')).toBe(false);
    expect(worldSnapshotAt(world, NOW)?.profiles.find((p) => p.ref === 'p1')?.version).toBe(2);
  });
});
