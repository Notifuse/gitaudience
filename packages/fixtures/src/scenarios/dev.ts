import { specialCases } from '../world/plan.js';
import { defaultParams } from './defaults.js';
import { demoCompare } from './demo.js';
import type { ScenarioParams } from './types.js';

/**
 * The `dev` scenario (v17, fiche 23): 300 people by default across two
 * fictitious projects — `orbit` (primary, 250 people, `neravo/orbit`, sole
 * carrier of the `sync_incomplete` incident and of the special cases / step 8
 * team work) and `beacon` (secondary, 50 people, `neravo/beacon`, stays under
 * the 500-person free limit) — three real comparison repositories and the
 * whole real catalog.
 */
export const DEV_PRIMARY_PEOPLE = 250;
export const DEV_SECONDARY_PEOPLE = 50;
export const DEV_PEOPLE = DEV_PRIMARY_PEOPLE + DEV_SECONDARY_PEOPLE;

/** Fictitious GitHub owner id of `neravo` (≥ 10¹²). */
export const DEV_OWNER_GITHUB_ID = 4_000_000_000_001;

function splitDevPeople(total: number): { primary: number; secondary: number } {
  if (total === DEV_PEOPLE) return { primary: DEV_PRIMARY_PEOPLE, secondary: DEV_SECONDARY_PEOPLE };
  if (total <= 1) return { primary: Math.max(1, total), secondary: 1 };
  const sixth = Math.max(1, Math.round(total / 6));
  const secondary =
    total > specialCases.length
      ? Math.min(DEV_SECONDARY_PEOPLE, Math.max(1, Math.min(total - specialCases.length, sixth)))
      : Math.min(DEV_SECONDARY_PEOPLE, Math.max(1, Math.min(total - 1, sixth)));
  return { primary: total - secondary, secondary };
}

export function devScenario(people: number = DEV_PEOPLE): ScenarioParams {
  const { primary, secondary } = splitDevPeople(people);
  const compareRepos = demoCompare
    .slice(0, 3)
    .map((spec, index) => ({ repo: spec.repo, share: [0.2, 0.1, 0.05][index] ?? 0.05 }));
  return {
    ...defaultParams,
    name: 'dev',
    people: primary + secondary,
    instanceName: 'GitAudience dev',
    projects: [
      {
        slug: 'orbit',
        primary: true,
        people: primary,
        ownerGithubId: DEV_OWNER_GITHUB_ID,
        ownRepo: {
          kind: 'fictitious',
          fullName: 'neravo/orbit',
          description: 'Self-hosted webhook relay and job scheduler.',
          topics: ['webhooks', 'automation', 'self-hosted', 'scheduler'],
          language: 'TypeScript',
          ageDays: 1300,
        },
        compareRepos,
        syncIncident: true,
        specialCases: true,
      },
      {
        slug: 'beacon',
        primary: false,
        people: secondary,
        ownerGithubId: DEV_OWNER_GITHUB_ID,
        ownRepo: {
          kind: 'fictitious',
          fullName: 'neravo/beacon',
          description: 'Command line and status monitor for neravo/orbit.',
          topics: ['cli', 'webhooks'],
          language: 'Go',
          ageDays: 700,
        },
        compareRepos,
        syncIncident: false,
        specialCases: false,
      },
    ],
    // The whole real catalog, as demo: a capped list reads 3,000 distinct repositories, and no
    // synthetic repository outside perf (#82).
    catalog: { real: 'all', total: null },
    sample: null,
  };
}
