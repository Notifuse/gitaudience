import { readFileSync } from 'node:fs';
import { fixtureCatalogSchema } from '@gitaudience/shared';
import type { DrawSource } from '../prng.js';
import { daysBefore } from './time.js';
import type { CatalogRepo } from './types.js';

/**
 * The real catalog (fiche 23, #82): `packages/fixtures/data/catalog.json`,
 * the most starred public repositories with their public metadata only
 * (no description) and the date of the record, rebuilt by
 * `scripts/build-catalog.mjs` (network, never in the CI). Read once,
 * checked by its schema (a JSON frontier).
 */
export interface RealCatalog {
  recordedAt: string;
  repos: readonly CatalogRepo[];
}

let cached: RealCatalog | undefined;

export function realCatalog(): RealCatalog {
  if (cached !== undefined) return cached;
  const raw: unknown = JSON.parse(readFileSync(new URL('../../data/catalog.json', import.meta.url), 'utf8'));
  const parsed = fixtureCatalogSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `packages/fixtures/data/catalog.json: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  }
  const repos: CatalogRepo[] = parsed.data.repos
    .map((repo) => ({
      githubId: repo.github_id,
      fullName: repo.full_name,
      // Descriptions are not recorded (#82): free texts may name a person or hold an address.
      description: null,
      topics: repo.topics,
      stargazerCount: repo.stargazer_count,
      createdAt: repo.created_at,
      synthetic: false,
    }))
    .sort((a, b) => b.stargazerCount - a.stargazerCount || a.githubId - b.githubId);
  cached = { recordedAt: parsed.data.recorded_at, repos };
  return cached;
}

/** github_id of synthetic repositories: ≥ 2·10¹², apart from the people and organisations (≥ 10¹²). */
export const SYNTHETIC_REPO_ID_BASE = 2_000_000_000_000;

const syntheticWords = ['kit', 'core', 'cli', 'sdk', 'ui', 'api', 'lab', 'hub', 'box', 'ops', 'db', 'run'];

/**
 * Synthetic repository `k` completing the real catalog (perf only, #82):
 * names marked `fixture-…`, star counts continuing the real ones downwards,
 * created one to fourteen years before `now` (a simulated date).
 */
export function syntheticRepo(draws: DrawSource, k: number, belowStars: number, now: Date): CatalogRepo {
  const s = draws.stream('synthetic_repo', k, 'meta');
  const word = s.pick(syntheticWords);
  const createdAt = daysBefore(now, s.int(365, 14 * 365));
  return {
    githubId: SYNTHETIC_REPO_ID_BASE + k,
    fullName: `fixture-org-${k}/${word}-${k}`,
    description: `Synthetic repository ${k} of the fictitious catalog.`,
    topics: [word],
    stargazerCount: Math.max(1, Math.floor(belowStars * (1 - s.next() * 0.5) * (1000 / (1000 + k)))),
    createdAt,
    synthetic: true,
  };
}
