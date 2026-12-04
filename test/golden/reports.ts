import type { Executor } from '@gitaudience/db';
import { applyPersonEvent } from '@gitaudience/db/lifecycle/write';
import type { Fact, StoredFactValue, StoredPayload } from '@gitaudience/shared';
import {
  makeAudienceStar,
  makeCompareRepo,
  makeEnrichment,
  makeGithubRepo,
  makeMember,
  makePayload,
  makePerson,
  makeStar,
  makeStarredRead,
  makeTargetProfile,
  skipPerson,
} from '../factories/index.js';
import { RecordingJobSink } from '../support/jobs.js';

/**
 * The golden set of the reports (fiche 18, T18.1, v17, AGENTS.md §7): 16 people
 * written by hand, without the generator, and the figures expected of each
 * report, computed by hand from the table below (`TEST_NOW` =
 * 2026-11-17T09:00Z: the 12 months go from December 2025 to November 2026;
 * the last 4 quarters start on 2026-01-01).
 *
 * Project repository: A (`acme/alpha`, created on 2026-01-15, public count 40).
 * Comparison repositories: X (`other/x`, public count 1,000) and Y (`other/y`,
 * public count 400).
 *
 * | p | A | list | X | Y | place | state | roles | decision_maker | company_size | employer |
 * |---|---|---|---|---|---|---|---|---|---|---|
 * | g1 | 2026-11-10 | complete | 2026-11-12 | | FR Paris | done | founder, cto | yes | small | Acme |
 * | g2 | 2026-11-01 | complete | 2026-11-03 | 2026-06-01 | FR Lyon | done | backend | no | small | Acme |
 * | g3 | 2026-10-20 | capped | 2026-01-01 | 2026-02-01 | FR Paris | done | cto | yes | large | Globex |
 * | g4 | 2026-09-15 | complete | | 2026-09-16 | DE Berlin | done | backend | no | large | Globex |
 * | g5 | 2026-08-01 | complete | 2026-08-05 | 2026-08-06 | DE Berlin | done | unknown | unknown | unknown | none |
 * | g6 | 2026-07-01 | hidden | 2026-07-02 | | US New York | done | founder | yes | small | Initech |
 * | g7 | 2026-06-01 | pending | | | US San Francisco | pending | | | | |
 * | g8 | 2026-05-01 | complete | | | US New York | to_review | cto | yes | large | none |
 * | g9 | 2026-04-01 | complete | 2026-03-01 | | GB London | skipped | | | | |
 * | g10 | 2026-03-01 | complete | | | none | pending | | | | |
 * | g11 | 2025-12-15 | complete | 2025-12-20 | 2025-12-16 | FR Paris | done | backend | no | small | Acme |
 * | g12 | 2025-06-01 | complete | | | JP Tokyo | done | cto | yes | large | Initech |
 * | g13 | 2026-10-01 | complete | 2026-10-02 | | FR Nice | done | founder | yes | small | Initech |
 * | g14 | 2026-11-15 | pending | | | none | pending | | | | |
 * | g15 (suspect) | 2026-11-11 | complete | 2026-11-11 | | FR Paris | done | founder | yes | small | Acme |
 * | g16 (gone) | 2026-02-01 | complete | | | FR Paris | pending | | | | |
 *
 * All the stars are at noon UTC; `first_starred_at` is the star on A.
 *
 * Dominant languages: Go for g1, g2, g4, g13 and g15; Rust for g3 and g11;
 * TypeScript for g6; none for the others. The golden profile (active,
 * version 1) scores g1 `high`, g2 `medium`, g15 (suspect) `high`, and g10
 * `low`: g10 is enriched (no employer, no fact), then relaunched (E14), so
 * it is `pending` with its score.
 */

/** The facts of the golden configuration: one `multi`, one `bool`, one `choice` of the company. */
export const goldenFacts: Fact[] = [
  {
    key: 'roles',
    label: 'Roles',
    description: 'The jobs of the person.',
    type: 'multi',
    scope: 'person',
    options: [
      { key: 'founder', label: 'Founder' },
      { key: 'cto', label: 'CTO' },
      { key: 'backend', label: 'Backend' },
    ],
  },
  {
    key: 'decision_maker',
    label: 'Decision maker',
    description: 'Chooses the tools.',
    type: 'bool',
    scope: 'person',
  },
  {
    key: 'company_size',
    label: 'Company size',
    description: 'Small or large.',
    type: 'choice',
    scope: 'company',
    ordered: true,
    options: [
      { key: 'small', label: 'Small' },
      { key: 'large', label: 'Large' },
    ],
  },
];

type Employer = 'Acme' | 'Globex' | 'Initech';
type ListState = 'complete' | 'capped' | 'hidden' | 'pending';

interface GoldenPerson {
  name: string;
  a: string;
  list: ListState;
  x?: string;
  y?: string;
  country?: string;
  city?: string;
  state: 'done' | 'pending' | 'to_review' | 'skipped';
  roles?: string[] | 'unknown';
  decisionMaker?: boolean | 'unknown';
  size?: string;
  employer?: Employer;
  suspect?: boolean;
  gone?: boolean;
  /** `people.languages` (the first is the dominant one). */
  languages?: string[];
  /** The score of the golden profile in the enrichment; a person `pending` with a score is enriched, then relaunched. */
  score?: 'high' | 'medium' | 'low';
}

const at = (day: string) => `${day}T12:00:00.000Z`;

export const goldenPeople: GoldenPerson[] = [
  {
    name: 'g1',
    languages: ['Go'],
    score: 'high',
    a: '2026-11-10',
    list: 'complete',
    x: '2026-11-12',
    country: 'FR',
    city: 'Paris',
    state: 'done',
    roles: ['founder', 'cto'],
    decisionMaker: true,
    size: 'small',
    employer: 'Acme',
  },
  {
    name: 'g2',
    languages: ['Go', 'Rust'],
    score: 'medium',
    a: '2026-11-01',
    list: 'complete',
    x: '2026-11-03',
    y: '2026-06-01',
    country: 'FR',
    city: 'Lyon',
    state: 'done',
    roles: ['backend'],
    decisionMaker: false,
    size: 'small',
    employer: 'Acme',
  },
  {
    name: 'g3',
    languages: ['Rust'],
    a: '2026-10-20',
    list: 'capped',
    x: '2026-01-01',
    y: '2026-02-01',
    country: 'FR',
    city: 'Paris',
    state: 'done',
    roles: ['cto'],
    decisionMaker: true,
    size: 'large',
    employer: 'Globex',
  },
  {
    name: 'g4',
    languages: ['Go'],
    a: '2026-09-15',
    list: 'complete',
    y: '2026-09-16',
    country: 'DE',
    city: 'Berlin',
    state: 'done',
    roles: ['backend'],
    decisionMaker: false,
    size: 'large',
    employer: 'Globex',
  },
  {
    name: 'g5',
    a: '2026-08-01',
    list: 'complete',
    x: '2026-08-05',
    y: '2026-08-06',
    country: 'DE',
    city: 'Berlin',
    state: 'done',
    roles: 'unknown',
    decisionMaker: 'unknown',
    size: 'unknown',
  },
  {
    name: 'g6',
    languages: ['TypeScript'],
    a: '2026-07-01',
    list: 'hidden',
    x: '2026-07-02',
    country: 'US',
    city: 'New York',
    state: 'done',
    roles: ['founder'],
    decisionMaker: true,
    size: 'small',
    employer: 'Initech',
  },
  { name: 'g7', a: '2026-06-01', list: 'pending', country: 'US', city: 'San Francisco', state: 'pending' },
  {
    name: 'g8',
    a: '2026-05-01',
    list: 'complete',
    country: 'US',
    city: 'New York',
    state: 'to_review',
    roles: ['cto'],
    decisionMaker: true,
    size: 'large',
  },
  { name: 'g9', a: '2026-04-01', list: 'complete', x: '2026-03-01', country: 'GB', city: 'London', state: 'skipped' },
  { name: 'g10', score: 'low', a: '2026-03-01', list: 'complete', state: 'pending' },
  {
    name: 'g11',
    languages: ['Rust', 'Go'],
    a: '2025-12-15',
    list: 'complete',
    x: '2025-12-20',
    y: '2025-12-16',
    country: 'FR',
    city: 'Paris',
    state: 'done',
    roles: ['backend'],
    decisionMaker: false,
    size: 'small',
    employer: 'Acme',
  },
  {
    name: 'g12',
    a: '2025-06-01',
    list: 'complete',
    country: 'JP',
    city: 'Tokyo',
    state: 'done',
    roles: ['cto'],
    decisionMaker: true,
    size: 'large',
    employer: 'Initech',
  },
  {
    name: 'g13',
    languages: ['Go'],
    a: '2026-10-01',
    list: 'complete',
    x: '2026-10-02',
    country: 'FR',
    city: 'Nice',
    state: 'done',
    roles: ['founder'],
    decisionMaker: true,
    size: 'small',
    employer: 'Initech',
  },
  { name: 'g14', a: '2026-11-15', list: 'pending', state: 'pending' },
  {
    name: 'g15',
    languages: ['Go'],
    score: 'high',
    a: '2026-11-11',
    list: 'complete',
    x: '2026-11-11',
    country: 'FR',
    city: 'Paris',
    state: 'done',
    roles: ['founder'],
    decisionMaker: true,
    size: 'small',
    employer: 'Acme',
    suspect: true,
  },
  { name: 'g16', a: '2026-02-01', list: 'complete', country: 'FR', city: 'Paris', state: 'pending', gone: true },
];

export interface GoldenWorld {
  projectId: number;
  repos: { a: number; x: number; y: number };
  githubRepos: { x: number; y: number };
  /** `people.id` by name (`g1`…). */
  people: Record<string, number>;
  /** The id of the to_review enrichment of g8. */
  toReview: number;
  /** The id of the golden profile. */
  profile: number;
}

function payloadOf(person: GoldenPerson, profile: number): StoredPayload {
  const facts: Record<string, StoredFactValue> = {
    roles:
      person.roles === undefined || person.roles === 'unknown'
        ? { value: 'unknown' }
        : { values: person.roles.map((key) => ({ key, source: 's1' })) },
    decision_maker:
      person.decisionMaker === undefined || person.decisionMaker === 'unknown'
        ? { value: 'unknown' }
        : { value: person.decisionMaker, source: 's1' },
    company_size:
      person.size === undefined || person.size === 'unknown'
        ? { value: 'unknown' }
        : { value: person.size, source: 's1' },
  };
  return makePayload({
    employer:
      person.employer === undefined
        ? 'unknown'
        : { name: person.employer, domain: `${person.employer.toLowerCase()}.example`, source: 's1' },
    facts: person.state === 'pending' ? {} : facts,
    profile_scores: person.score === undefined ? {} : { [String(profile)]: { level: person.score } },
  });
}

/**
 * Writes the golden set through the factories (`applyPersonEvent` for every
 * state), on a project whose configuration of `goldenFacts` is published.
 */
export async function writeReportsGolden(db: Executor, now: Date, projectId: number): Promise<GoldenWorld> {
  const gx = await makeGithubRepo(db, { fullName: 'other/x', stargazerCount: 1000 });
  const gy = await makeGithubRepo(db, { fullName: 'other/y', stargazerCount: 400 });
  const x = await makeCompareRepo(db, { projectId, fullName: 'other/x', githubRepoId: gx.id });
  const y = await makeCompareRepo(db, { projectId, fullName: 'other/y', githubRepoId: gy.id });
  const profile = (await makeTargetProfile(db, { projectId, name: 'Golden profile' })).profile;
  const actor = (await makeMember(db)).id;
  const ids: Record<string, number> = {};
  let toReview = 0;
  for (const person of goldenPeople) {
    const row = await makePerson(
      db,
      {
        projectId,
        login: person.name,
        name: `Person ${person.name}`,
        firstStarredAt: new Date(at(person.a)),
        countryCode: person.country ?? null,
        city: person.city ?? null,
        suspectAuto: person.suspect === true,
        goneAt: person.gone === true ? now : null,
        languages: person.languages ?? [],
      },
      { now },
    );
    ids[person.name] = row.id;
    await makeStar(db, { projectId, personId: row.id, starredAt: new Date(at(person.a)) });
    await makeStarredRead(db, { projectId, personId: row.id, state: person.list });
    if (person.x !== undefined) {
      await makeAudienceStar(db, {
        projectId,
        personId: row.id,
        repoId: gx.id,
        starredAt: new Date(at(person.x)),
      });
    }
    if (person.y !== undefined) {
      await makeAudienceStar(db, {
        projectId,
        personId: row.id,
        repoId: gy.id,
        starredAt: new Date(at(person.y)),
      });
    }
    const scoredPending = person.state === 'pending' && person.score !== undefined;
    if (person.state === 'done' || person.state === 'to_review' || scoredPending) {
      const enrichment = await makeEnrichment(
        db,
        {
          projectId,
          personId: row.id,
          reviewState: person.state === 'to_review' ? 'to_review' : 'ok',
          payload: payloadOf(person, profile.id),
          profileVersions: person.score === undefined ? {} : { [String(profile.id)]: 1 },
        },
        { now },
      );
      if (person.state === 'to_review') toReview = enrichment.id;
    }
    if (scoredPending) {
      // E14: relaunched by an owner, `pending` again with its projections (its score) kept.
      await db.transaction((tx) =>
        applyPersonEvent(tx, new RecordingJobSink(), {
          projectId,
          personId: row.id,
          event: { type: 'relaunched', actor },
          now,
        }),
      );
    }
    if (person.state === 'skipped') await skipPerson(db, row.id, 'no_public_info', { now });
  }
  return {
    projectId,
    repos: { a: projectId, x: x.id, y: y.id },
    githubRepos: { x: gx.id, y: gy.id },
    people: ids,
    toReview,
    profile: profile.id,
  };
}

/** The KPI of the dashboard (by hand from the table). */
export const goldenKpis = {
  stargazers: 15,
  suspects: 1,
  audience: 14,
  new30Days: 4,
  enriched: 9,
  pending: 3,
  toReview: 1,
  skipped: 1,
  error: 0,
  withEmployer: 8,
  companies: 3,
  /** No person of the golden world declares a company on GitHub (`people.company` null). */
  declaredCompanies: 0,
};

/** The cumulated stars of A over 12 months: g12 before, g16 (gone) in Feb, 2 in Oct (g13, g3), 4 in Nov (g2, g1, g15, g14). */
export const goldenCurve = [
  ['2025-12-01T00:00:00.000Z', 1],
  ['2026-01-01T00:00:00.000Z', 2],
  ['2026-02-01T00:00:00.000Z', 2],
  ['2026-03-01T00:00:00.000Z', 3],
  ['2026-04-01T00:00:00.000Z', 4],
  ['2026-05-01T00:00:00.000Z', 5],
  ['2026-06-01T00:00:00.000Z', 6],
  ['2026-07-01T00:00:00.000Z', 7],
  ['2026-08-01T00:00:00.000Z', 8],
  ['2026-09-01T00:00:00.000Z', 9],
  ['2026-10-01T00:00:00.000Z', 10],
  ['2026-11-01T00:00:00.000Z', 12],
  ['2026-11-17T09:00:00.000Z', 16],
] as const;

/** The 12 month starts of the period, December 2025 to November 2026. */
export const goldenMonths = [
  '2025-12-01',
  '2026-01-01',
  '2026-02-01',
  '2026-03-01',
  '2026-04-01',
  '2026-05-01',
  '2026-06-01',
  '2026-07-01',
  '2026-08-01',
  '2026-09-01',
  '2026-10-01',
  '2026-11-01',
].map((day) => `${day}T00:00:00.000Z`);
