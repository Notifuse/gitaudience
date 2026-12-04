import type { FixtureSample, FixtureScenario } from '@gitaudience/shared';

/**
 * What the world means of a person's work (fiche 23), used to build its
 * public profile (title, stack, company) and the facts of the payloads of
 * the agent (`world/agent.ts`).
 */
export type Seniority = 'junior' | 'mid' | 'senior' | 'lead' | 'executive' | 'unknown';
export type Employment = 'employee' | 'founder' | 'freelance' | 'student' | 'unknown';

/** A table of weights (they need not sum to 1). */
export type Weights<K extends string> = readonly (readonly [K, number])[];

/** A real public repository, with its public metadata only, as recorded (fiche 23). */
export interface RealRepo {
  githubId: number;
  fullName: string;
  description: string | null;
  topics: string[];
  language: string | null;
  /** Public creation date (`YYYY-MM-DD`). */
  createdAt: string;
  stargazerCount: number;
}

/** An "own" repository: real (the demo repo) or fictitious (v17: one per project, #115). */
export type OwnRepoSpec =
  | { kind: 'real'; repo: RealRepo; curve: StarCurve }
  | {
      kind: 'fictitious';
      fullName: string;
      description: string;
      topics: string[];
      language: string;
      /** Age of the repository, in days before `now`. */
      ageDays: number;
    };

/** A comparison repository and the share of the audience (whose list is read) that stars it. */
export interface CompareRepoSpec {
  /** A repository of `demo.compare`, or a repository of the real catalog named by its `full_name` (perf). */
  repo: RealRepo | { catalogFullName: string };
  share: number;
}

/**
 * The shape of the stars of a real repository over time: segments between
 * public dates (`YYYY-MM-DD`, or `reference` for the date of the record),
 * each with its share of the stars.
 */
export interface StarCurve {
  segments: readonly { from: string; to: string; share: number }[];
}

export interface Distributions {
  role: Weights<string>;
  seniority: Weights<Seniority>;
  employment: Weights<Employment>;
  /** Country codes; `other` spreads over the other countries of the vocabulary. */
  country: Weights<string>;
  /** Size segments of the employers (the pools a person draws its employer from), or `unknown`. */
  employerSize: Weights<string>;
  /** Industry segments of the employers, or `unknown`. */
  industry: Weights<string>;
}

/** One project of a scenario (v17, fiche 23, #115: one public repository per project). */
export interface ProjectSpec {
  /** URL slug of the project (`orbit`, `beacon`, `n8n`, `sync-engine`, `sync-studio`). */
  slug: string;
  /** Primary project carries the special cases plan and step 8 team work (fiche 23). */
  primary: boolean;
  /** People in this project's audience (the sample size, in the demo). */
  people: number;
  /** The single public repository of this project. */
  ownRepo: OwnRepoSpec;
  /** Numeric GitHub owner id (`< 10¹²` for a real owner, `>= 10¹²` for a fictitious owner). */
  ownerGithubId: number;
  /** Comparison repositories of this project (`compare_repos`). */
  compareRepos: readonly CompareRepoSpec[];
  /** One pass of this project's repository ends `incomplete`, with its alert (`dev` primary only). */
  syncIncident: boolean;
  /** The special cases of the plan (states and edge cases) are given to the first people of this project. */
  specialCases: boolean;
}

export interface ScenarioParams {
  name: FixtureScenario;
  /** Total people across all projects of the scenario. */
  people: number;
  instanceName: string;
  projects: readonly ProjectSpec[];
  /** Real repositories of the catalog kept (`all` or the most starred n), completed with synthetic ones up to `total`. */
  catalog: { real: number | 'all'; total: number | null };
  sample: FixtureSample | null;
  distributions: Distributions;
  /** Starred lists: log-normal of median `median` and mean ≈ `mean` with `cappedShare` capped at `cap` (fiche 23). */
  starredLists: {
    median: number;
    mean: number;
    cappedShare: number;
    cap: number;
    hiddenShare: number;
    pendingShare: number;
  };
  /** Shares among all the people. */
  shares: {
    location: number;
    emailPublic: number;
    orgs: number;
    suspect: number;
    gone: number;
    outOfAudience: number;
    profileChange: number;
    /** At least one address in the dossier of the crawler (fiche 23: 15 %). */
    emailAgent: number;
    /** A second role, distinct, among the people whose first role is known (fiche 23: 30 %). */
    secondRole: number;
  };
  /**
   * The first answer of the agent to a person served (fiche 23, « États
   * couverts »: about 76 % done, 3 % to review, 5 % skipped, 1 % in error
   * and 15 % left pending, 85 % of the audience being served).
   */
  agent: { ok: number; toReview: number; skipped: number; error: number };
}
