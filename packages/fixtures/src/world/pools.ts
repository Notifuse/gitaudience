import { UNKNOWN_VALUE } from '@gitaudience/shared';
import type { DrawSource, Stream } from '../prng.js';
import type { Weights } from '../scenarios/types.js';
import type { EmployerFacts, Tri } from './agent-types.js';
import type { NameBook } from './names.js';
import type { WorldEmployer, WorldOrg } from './types.js';

/** github_id of fictitious organisations from 10¹² + 1, of fictitious people from 10¹² + 10⁶ (fiche 23: ≥ 10¹²). */
export const ORG_ID_BASE = 1_000_000_000_000;
export const PERSON_ID_BASE = 1_000_001_000_000;

/** A draw of rank in [0, n) with a power law (rank 0 the most likely). */
export function zipfRank(s: Stream, n: number, exponent = 1.1): number {
  if (n <= 1) return 0;
  // Inverse of the continuous power law on [1, n + 1).
  const u = s.next();
  const a = 1 - exponent;
  const rank = (u * ((n + 1) ** a - 1) + 1) ** (1 / a) - 1;
  return Math.min(n - 1, Math.max(0, Math.floor(rank)));
}

/**
 * Employers (fiche 23): one pool per (size, industry) segment, sized for
 * about one employer per five employed people; a person draws its segment
 * from the distributions, then an employer of the segment by a power law.
 */
export interface EmployerPools {
  employers: WorldEmployer[];
  segment(size: string, industry: string): { offset: number; count: number };
}

/**
 * Assigns a categorical employer fact across employers sorted by expected Zipf
 * headcount descending, in stratified blocks of `blockSize` (shuffled per
 * block by the PRNG): keeps one fixed value per employer (#86) and independent
 * facts, while ensuring people-weighted distributions stay within ±2 points of
 * their target even under Zipf concentration (T23.4).
 */
function stratifiedAssign<T>(
  orderedIndices: readonly number[],
  blockCounts: readonly (readonly [T, number])[],
  draws: DrawSource,
  factName: string,
): T[] {
  const blockSize = blockCounts.reduce((sum, [, count]) => sum + count, 0);
  const template: T[] = [];
  for (const [value, count] of blockCounts) {
    for (let k = 0; k < count; k += 1) template.push(value);
  }
  const weights: readonly (readonly [T, number])[] = blockCounts.map(([value, count]) => [value, count] as const);
  const out = new Array<T>(orderedIndices.length);
  for (let start = 0; start < orderedIndices.length; start += blockSize) {
    const slice = orderedIndices.slice(start, start + blockSize);
    const tier = Math.floor(start / blockSize);
    const stream = draws.stream('employer_fact', tier, factName);
    let values: T[];
    if (slice.length === blockSize) {
      values = [...template];
      for (let i = values.length - 1; i > 0; i -= 1) {
        const j = stream.int(0, i);
        const tmp = values[i];
        const swap = values[j];
        if (tmp !== undefined && swap !== undefined) {
          values[i] = swap;
          values[j] = tmp;
        }
      }
    } else {
      values = slice.map(() => stream.weighted(weights));
    }
    for (let k = 0; k < slice.length; k += 1) {
      const idx = slice[k];
      const val = values[k];
      if (idx !== undefined && val !== undefined) out[idx] = val;
    }
  }
  return out;
}

export function buildEmployers(
  draws: DrawSource,
  employed: number,
  sizes: Weights<string>,
  industries: Weights<string>,
  book: NameBook,
  names: { tools: readonly string[]; products: readonly string[] },
): EmployerPools {
  const sizeTotal = sizes.reduce((sum, [, weight]) => sum + weight, 0);
  const industryTotal = industries.reduce((sum, [, weight]) => sum + weight, 0);
  const raw: Array<{
    index: number;
    name: string;
    domain: string | null;
    size: string;
    industry: string;
    expectedPeople: number;
  }> = [];
  const segments = new Map<string, { offset: number; count: number }>();

  for (const [size, sizeWeight] of sizes) {
    for (const [industry, industryWeight] of industries) {
      const expected = (employed * sizeWeight * industryWeight) / (sizeTotal * industryTotal);
      const count = Math.max(1, Math.ceil(expected / 5));
      segments.set(`${size}|${industry}`, { offset: raw.length, count });
      let harmonic = 0;
      for (let j = 0; j < count; j += 1) harmonic += 1 / (j + 1) ** 1.1;
      for (let j = 0; j < count; j += 1) {
        const index = raw.length;
        const { name, slug } = book.draw(draws.stream('employer', index, 'name'));
        raw.push({
          index,
          name,
          // The domain of an employer is its slug under `.example` (fiche 23, #82).
          domain: draws.stream('employer', index, 'identity').chance(0.9) ? `${slug}.example` : null,
          size,
          industry,
          expectedPeople: expected / harmonic / (j + 1) ** 1.1,
        });
      }
    }
  }

  // Sort employers by expected Zipf headcount descending for stratified fact assignment.
  const byWeight = raw
    .map((entry) => entry.index)
    .sort((a, b) => (raw[b]?.expectedPeople ?? 0) - (raw[a]?.expectedPeople ?? 0) || a - b);

  // Target shares (fiche 23 « Distributions »), expressed as exact counts in blocks of 20:
  // competitor_tool: 45% known (9/20); company_stage: 40/30/20/10 (8/6/4/2);
  // self_hosted: 30/40/30 (6/8/6); main_product: 60% known (12/20); has_public_api: 25/45/30 (5/9/6).
  const competitorKnown = stratifiedAssign<boolean>(
    byWeight,
    [
      [true, 9],
      [false, 11],
    ],
    draws,
    'competitor',
  );
  const companyStage = stratifiedAssign<EmployerFacts['company_stage']>(
    byWeight,
    [
      ['startup', 8],
      ['scaleup', 6],
      ['established', 4],
      [UNKNOWN_VALUE, 2],
    ],
    draws,
    'company_stage',
  );
  const selfHosted = stratifiedAssign<Tri>(
    byWeight,
    [
      [true, 6],
      [false, 8],
      [UNKNOWN_VALUE, 6],
    ],
    draws,
    'self_hosted',
  );
  const mainProductKnown = stratifiedAssign<boolean>(
    byWeight,
    [
      [true, 12],
      [false, 8],
    ],
    draws,
    'main_product',
  );
  const hasPublicApi = stratifiedAssign<Tri>(
    byWeight,
    [
      [true, 5],
      [false, 9],
      [UNKNOWN_VALUE, 6],
    ],
    draws,
    'has_public_api',
  );

  const employers: WorldEmployer[] = raw.map((entry) => {
    const s = (draw: string) => draws.stream('employer', entry.index, draw);
    let competitor: EmployerFacts['competitor_tool'] = UNKNOWN_VALUE;
    if (competitorKnown[entry.index]) {
      const first = s('competitor_first').pick(names.tools);
      const second = s('competitor_second').pick(names.tools.filter((tool) => tool !== first));
      competitor = s('competitor_count').chance(0.2) ? [first, second] : [first];
    }
    const facts: EmployerFacts = {
      competitor_tool: competitor,
      company_stage: companyStage[entry.index] ?? UNKNOWN_VALUE,
      self_hosted: selfHosted[entry.index] ?? UNKNOWN_VALUE,
      main_product: mainProductKnown[entry.index] ? s('main_product_name').pick(names.products) : UNKNOWN_VALUE,
      has_public_api: hasPublicApi[entry.index] ?? UNKNOWN_VALUE,
    };
    return {
      index: entry.index,
      name: entry.name,
      domain: entry.domain,
      size: entry.size,
      industry: entry.industry,
      facts,
    };
  });

  return {
    employers,
    segment(size, industry) {
      const found = segments.get(`${size}|${industry}`);
      if (found === undefined) throw new Error(`no employer segment ${size}|${industry}`);
      return found;
    },
  };
}

/** Fictitious organisations: about one for 20 people; their login is the slug of their name (#82). */
export function buildOrgs(draws: DrawSource, people: number, book: NameBook): WorldOrg[] {
  const count = Math.max(5, Math.ceil(people / 20));
  const orgs: WorldOrg[] = [];
  for (let j = 0; j < count; j += 1) {
    const { name, slug } = book.draw(draws.stream('org', j, 'name'));
    orgs.push({ githubId: ORG_ID_BASE + 1 + j, login: slug, name });
  }
  return orgs;
}
