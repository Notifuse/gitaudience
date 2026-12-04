import type { Distributions, ScenarioParams } from './types.js';

/**
 * Default distributions (fiche 23, "Distributions : hypothèses
 * paramétrables"): a plausible B2B audience for an automation tool. They come
 * from no real audience. The demo uses them; dev and perf use them too, the
 * fiche giving no other values for these scenarios.
 */
export const defaultDistributions: Distributions = {
  role: [
    ['backend', 16],
    ['fullstack', 14],
    ['automation', 14],
    ['devops', 10],
    ['founder', 8],
    ['data', 6],
    ['growth', 6],
    ['agency', 6],
    ['cto', 4],
    ['marketing', 4],
    ['student', 3],
    ['unknown', 9],
  ],
  seniority: [
    ['junior', 10],
    ['mid', 25],
    ['senior', 25],
    ['lead', 10],
    ['executive', 8],
    ['unknown', 22],
  ],
  employment: [
    ['employee', 58],
    ['founder', 10],
    ['freelance', 14],
    ['student', 3],
    ['unknown', 15],
  ],
  country: [
    ['US', 20],
    ['DE', 9],
    ['IN', 9],
    ['BR', 6],
    ['FR', 5],
    ['GB', 5],
    ['NL', 3],
    ['ES', 3],
    ['CA', 3],
    ['PL', 2],
    ['other', 35],
  ],
  employerSize: [
    ['1', 4],
    ['2-10', 15],
    ['11-50', 19],
    ['51-200', 18],
    ['201-1000', 15],
    ['1001-5000', 11],
    ['5000+', 12],
    ['unknown', 6],
  ],
  industry: [
    ['saas', 24],
    ['agency', 10],
    ['consulting', 9],
    ['ecommerce', 8],
    ['ai', 8],
    ['fintech', 6],
    ['devtools', 6],
    ['health', 4],
    ['other', 21],
    ['unknown', 4],
  ],
};

/** What every scenario shares unless it says otherwise (fiche 23, "États couverts"). */
export const defaultParams: Omit<
  ScenarioParams,
  'name' | 'people' | 'instanceName' | 'projects' | 'catalog' | 'sample'
> = {
  distributions: defaultDistributions,
  starredLists: { median: 40, mean: 150, cappedShare: 0.03, cap: 3000, hiddenShare: 0.02, pendingShare: 0.03 },
  shares: {
    location: 0.65,
    emailPublic: 0.25,
    orgs: 0.3,
    suspect: 0.04,
    gone: 0.005,
    outOfAudience: 0.015,
    profileChange: 0.03,
    emailAgent: 0.15,
    secondRole: 0.3,
  },
  agent: { ok: 0.89, toReview: 0.04, skipped: 0.06, error: 0.01 },
};
