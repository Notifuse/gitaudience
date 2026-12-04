import { defaultParams } from './defaults.js';
import type { ScenarioParams } from './types.js';

/**
 * The `perf` scenario (v17, fiche 23, fiche 18): 100,000 people on the primary
 * project (`sync-engine`) + 1,000 people on the witness project (`sync-studio`)
 * to prove `EXPLAIN` plan isolation by `project_id` and `countProcessedCapped`
 * (T25.16), 10 comparison repositories (one starred by 40 % of the audience),
 * and 500,000 repositories (the real catalog completed with synthetic ones).
 * Starred lists: ≈ 15 M rows of `audience_stars` on the primary project.
 */
export const PERF_PEOPLE = 100_000;
export const PERF_WITNESS_PEOPLE = 1_000;
export const PERF_CATALOG = 500_000;

/** Fictitious GitHub owner id of `gadivo` (≥ 10¹²). */
export const PERF_OWNER_GITHUB_ID = 4_000_000_000_002;

/**
 * The 10 comparison repositories, named (well-known repositories created
 * years before the record, not new arrivals of the catalog), and their
 * shares.
 */
const compare: readonly (readonly [fullName: string, share: number])[] = [
  ['freeCodeCamp/freeCodeCamp', 0.4],
  ['donnemartin/system-design-primer', 0.2],
  ['torvalds/linux', 0.12],
  ['vuejs/vue', 0.08],
  ['ohmyzsh/ohmyzsh', 0.06],
  ['twbs/bootstrap', 0.05],
  ['supabase/supabase', 0.04],
  ['microsoft/terminal', 0.03],
  ['macrozheng/mall', 0.02],
  ['ocornut/imgui', 0.01],
];

export function perfScenario(people: number = PERF_PEOPLE): ScenarioParams {
  const primary = Math.max(1, people);
  const witness = Math.max(1, Math.min(PERF_WITNESS_PEOPLE, Math.round(primary / 100)));
  const compareRepos = compare.map(([catalogFullName, share]) => ({ repo: { catalogFullName }, share }));
  return {
    ...defaultParams,
    name: 'perf',
    people: primary + witness,
    instanceName: 'GitAudience perf',
    projects: [
      {
        slug: 'sync-engine',
        primary: true,
        people: primary,
        ownerGithubId: PERF_OWNER_GITHUB_ID,
        ownRepo: {
          kind: 'fictitious',
          fullName: 'gadivo/sync-engine',
          description: 'Sync engine for local-first apps.',
          topics: ['sync', 'local-first', 'database'],
          language: 'Rust',
          ageDays: 2000,
        },
        compareRepos,
        syncIncident: false,
        specialCases: true,
      },
      {
        slug: 'sync-studio',
        primary: false,
        people: witness,
        ownerGithubId: PERF_OWNER_GITHUB_ID,
        ownRepo: {
          kind: 'fictitious',
          fullName: 'gadivo/sync-studio',
          description: 'Admin studio for gadivo/sync-engine.',
          topics: ['admin', 'ui'],
          language: 'TypeScript',
          ageDays: 900,
        },
        compareRepos,
        syncIncident: false,
        specialCases: false,
      },
    ],
    catalog: { real: 'all', total: PERF_CATALOG },
    sample: null,
  };
}
