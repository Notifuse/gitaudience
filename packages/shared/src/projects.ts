import { z } from 'zod';
import { agentClientSchema } from './agent-clients.js';
import { entitlementStatusViewSchema } from './check.js';
import { compareRepoViewSchema, repoFullNameSchema } from './github.js';
import { enrichmentPhases, syncRunStatuses } from './sync.js';

/**
 * Multi-project model (v17, model §2.1, fiche 24, #115, #117, #123):
 * deterministic derivation and validation of `projects.slug` (1..48 chars,
 * 6 reserved slugs), `projects.mcp_server_name` (1..56 chars, no `__`),
 * cumulative AI goals (`projects.ai_goals`), and 7-step project onboarding
 * (`2..9`, `PROJECT_ONBOARDING_DONE = 9`).
 */

/** Maximum length of `projects.slug` (model §2.1, fiche 24). */
export const PROJECT_SLUG_MAX = 48;

/** SQL CHECK pattern of `projects.slug`: lowercase alphanumeric and hyphens, no edge hyphen. */
export const PROJECT_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/** Slugs reserved by the router and API (fiche 24): rejected as `projects.slug`. */
export const RESERVED_PROJECT_SLUGS = ['new', 'settings', 'api', 'mcp', 'login', 'health'] as const;
export type ReservedProjectSlug = (typeof RESERVED_PROJECT_SLUGS)[number];
const reservedSlugSet: ReadonlySet<string> = new Set(RESERVED_PROJECT_SLUGS);

export const projectSlugSchema = z
  .string()
  .regex(PROJECT_SLUG_PATTERN, '1 to 48 lowercase letters, digits or hyphens, without leading or trailing hyphen')
  .refine((slug) => !reservedSlugSet.has(slug), 'reserved project slug');

function normalizeSlugPart(raw: string, maxLength: number): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/, '');
}

/**
 * Deterministic derivation of `projects.slug` from `owner/name` (fiche 24):
 * 1. normalized repo name (truncated to 48 chars without trailing hyphen);
 * 2. if colliding with `existingSlugs` or one of the 6 reserved slugs, normalized `<owner>-<name>`;
 * 3. if still colliding, `-2`, `-3`… truncated to stay within 48 chars.
 */
export function deriveProjectSlug(repoFullName: string, existingSlugs: Iterable<string> = []): string {
  const taken = new Set<string>(RESERVED_PROJECT_SLUGS);
  for (const slug of existingSlugs) taken.add(slug.toLowerCase());

  const slash = repoFullName.indexOf('/');
  const owner = slash >= 0 ? repoFullName.slice(0, slash) : '';
  const name = slash >= 0 ? repoFullName.slice(slash + 1) : repoFullName;

  const byName = normalizeSlugPart(name, PROJECT_SLUG_MAX);
  if (byName !== '' && !taken.has(byName)) return byName;

  const byOwnerName = normalizeSlugPart(owner === '' ? name : `${owner}-${name}`, PROJECT_SLUG_MAX);
  if (byOwnerName !== '' && !taken.has(byOwnerName)) return byOwnerName;

  const base = byOwnerName !== '' ? byOwnerName : byName !== '' ? byName : 'project';
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const stem = base.slice(0, PROJECT_SLUG_MAX - suffix.length).replace(/-+$/, '') || 'p';
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Maximum length of `projects.mcp_server_name` (model §2.1, #117): leaves room for `-crawler` / `-decider` <= 64. */
export const PROJECT_MCP_SERVER_NAME_MAX = 56;

/** SQL CHECK pattern of `projects.mcp_server_name` (model §2.1, fiche 24). */
export const PROJECT_MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,55}$/;

export const projectMcpServerNameSchema = z
  .string()
  .regex(PROJECT_MCP_SERVER_NAME_PATTERN, 'a letter or a digit, then letters, digits, _ or - (56 characters at most)')
  .refine((name) => !name.includes('__'), 'never two _ in a row');

/** `PUT /api/projects/:slug/mcp-server-name` (owner, `administer`, fiche 22 & 24). */
export const projectMcpServerNameChangeSchema = z.strictObject({ mcp_server_name: projectMcpServerNameSchema });
export type ProjectMcpServerNameChange = z.infer<typeof projectMcpServerNameChangeSchema>;

/** `PUT /api/projects/:slug/agent-client` (owner, `administer`, model §2.1, fiche 22, #125). */
export const projectAgentClientChangeSchema = z.strictObject({ agent_client: agentClientSchema });
export type ProjectAgentClientChange = z.infer<typeof projectAgentClientChangeSchema>;

/**
 * Deterministic derivation of `projects.mcp_server_name` from `slug` (fiche 24):
 * `gitaudience-<slug>` truncated to 56 chars, with `-2`, `-3`… on case-insensitive collision.
 */
export function deriveMcpServerName(slug: string, existingNames: Iterable<string> = []): string {
  const taken = new Set<string>();
  for (const name of existingNames) taken.add(name.toLowerCase());

  const raw = `gitaudience-${slug}`;
  const first = raw.slice(0, PROJECT_MCP_SERVER_NAME_MAX).replace(/-+$/, '');
  if (!taken.has(first.toLowerCase())) return first;

  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const stem = raw.slice(0, PROJECT_MCP_SERVER_NAME_MAX - suffix.length).replace(/-+$/, '');
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** Suffix of the MCP server name used by a read-only (`read`) token (model §4.7, fiche 22, #139). */
const READ_MCP_SERVER_SUFFIX = '-read';

/**
 * Server name a read-only token registers in the client (`<mcp_server_name>-read`, model §4.7, #139):
 * the client configuration is per user (`-s user`, `~/.codex/config.toml`, `agy mcp add`), so the agent
 * and read tokens of one project need two distinct names on the same computer. Truncated so the result
 * stays within 56 characters and valid.
 */
export function readMcpServerName(mcpServerName: string): string {
  const server = projectMcpServerNameSchema.parse(mcpServerName);
  const maxStem = PROJECT_MCP_SERVER_NAME_MAX - READ_MCP_SERVER_SUFFIX.length;
  let stem: string;
  if (server.length <= maxStem) {
    stem = server.replace(/[-_]+$/, '');
  } else {
    const disambiguator = /-(\d+)$/.exec(server);
    const tail = disambiguator?.[0] ?? '';
    if (tail !== '' && tail.length < maxStem) {
      const head = server.slice(0, server.length - tail.length);
      const prefix = head.slice(0, maxStem - tail.length).replace(/[-_]+$/, '');
      stem = prefix.length > 0 ? `${prefix}${tail}` : server.slice(0, maxStem).replace(/[-_]+$/, '');
    } else {
      stem = server.slice(0, maxStem).replace(/[-_]+$/, '');
    }
  }
  return projectMcpServerNameSchema.parse(`${stem}${READ_MCP_SERVER_SUFFIX}`);
}

/**
 * The 3 cumulative AI goals (model §2.1, §4.8, fiche 16, #123), in canonical
 * order: `customers`, `traction`, `community`.
 */
export const aiGoals = ['customers', 'traction', 'community'] as const;
export type AiGoal = (typeof aiGoals)[number];

/** The 7 canonical non-empty subsets of `aiGoals` (matching `projects.ai_goals` SQL CHECK). */
export const AI_GOAL_COMBINATIONS: readonly (readonly AiGoal[])[] = [
  ['customers'],
  ['traction'],
  ['community'],
  ['customers', 'traction'],
  ['customers', 'community'],
  ['traction', 'community'],
  ['customers', 'traction', 'community'],
] as const;

/** Sorts a set of AI goals into canonical order `customers`, `traction`, `community` (deduplicated). */
export function normalizeAiGoals(goals: readonly AiGoal[]): AiGoal[] {
  const present = new Set<AiGoal>(goals);
  return aiGoals.filter((goal) => present.has(goal));
}

/**
 * `projects.ai_goals` input schema (fiche 16 & 21): 1 to 3 distinct goals,
 * normalized into canonical order; empty array or duplicate is refused.
 */
export const aiGoalsSchema = z
  .array(z.enum(aiGoals))
  .min(1)
  .max(aiGoals.length)
  .refine((goals) => new Set(goals).size === goals.length, 'each goal at most once')
  .transform((goals) => normalizeAiGoals(goals));

/**
 * Project onboarding steps (v17, fiche 21, model §2.1):
 * - step 1 creates the project at `onboarding_step = 2` (`PROJECT_ONBOARDING_START`);
 * - step 2 AI import writes `3` (`PROJECT_ONBOARDING_AI_IMPORT_STEP`);
 * - step 6 (`PROJECT_ONBOARDING_PUBLISH_FROM_STEP`) publication writes `7` (`PROJECT_ONBOARDING_PUBLISHED_STEP`);
 * - calibration completion writes `9` (`PROJECT_ONBOARDING_DONE`).
 */
export const PROJECT_ONBOARDING_START = 2;
export const PROJECT_ONBOARDING_AI_IMPORT_STEP = 3;
export const PROJECT_ONBOARDING_PUBLISH_FROM_STEP = 6;
export const PROJECT_ONBOARDING_PUBLISHED_STEP = 7;
/** Legacy post-calibration state, accepted when resuming older projects and sessions. */
export const PROJECT_ONBOARDING_CALIBRATION_DONE_STEP = 8;
export const PROJECT_ONBOARDING_DONE = 9;

/** Access rule of the v17 console for a project (fiche 16 & 21): owner led to onboarding while step < 9; member never. */
export function projectLeadsToOnboarding(input: { role: 'owner' | 'member'; onboardingStep: number }): boolean {
  return input.role === 'owner' && input.onboardingStep < PROJECT_ONBOARDING_DONE;
}

/** `PUT /api/projects/:slug/onboarding-step` (owner, `administer`, fiche 21). */
export const projectOnboardingStepChangeSchema = z.strictObject({
  step: z.number().int().min(PROJECT_ONBOARDING_START).max(PROJECT_ONBOARDING_DONE),
});
export type ProjectOnboardingStepChange = z.infer<typeof projectOnboardingStepChangeSchema>;

/** `DELETE /api/projects/:slug` (owner, `administer`, fiche 24): requires exact slug confirmation. */
export const projectDeleteInputSchema = z.strictObject({
  confirmation: z.string().min(1).max(PROJECT_SLUG_MAX),
});
export type ProjectDeleteInput = z.infer<typeof projectDeleteInputSchema>;

/** `POST /api/projects` (owner, `administer`, fiche 11 & 24): create a project for one granted public repo. */
export const projectCreateInputSchema = z.strictObject({
  full_name: repoFullNameSchema,
});
export type ProjectCreateInput = z.infer<typeof projectCreateInputSchema>;

/** Last `own_repo` sync pass summary shown on a project view (fiche 22). */
export const projectLastRunViewSchema = z.strictObject({
  status: z.enum(syncRunStatuses),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  read: z.number().int().min(0).nullable(),
});
export type ProjectLastRunView = z.infer<typeof projectLastRunViewSchema>;

/** Project tab/list item returned by `GET /api/projects` (fiche 24). */
export const projectSummaryViewSchema = z.strictObject({
  id: z.number().int().positive(),
  slug: z.string(),
  repoGithubId: z.number().int().positive(),
  repoOwnerGithubId: z.number().int().positive(),
  repoOwnerLogin: z.string(),
  repoFullName: z.string(),
  onboardingStep: z.number().int().min(PROJECT_ONBOARDING_START).max(PROJECT_ONBOARDING_DONE),
  mcpServerName: z.string(),
  agentClient: agentClientSchema,
  blockedByLimit: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type ProjectSummaryView = z.infer<typeof projectSummaryViewSchema>;

/** `GET /api/projects` (fiche 24). */
export const projectListViewSchema = z.strictObject({
  projects: z.array(projectSummaryViewSchema),
});
export type ProjectListView = z.infer<typeof projectListViewSchema>;

/** `GET/POST /api/projects/:slug` and project settings writes (fiche 22 & 24). */
export const projectViewSchema = z.strictObject({
  id: z.number().int().positive(),
  slug: z.string(),
  repoGithubId: z.number().int().positive(),
  repoOwnerGithubId: z.number().int().positive(),
  repoOwnerLogin: z.string(),
  repoFullName: z.string(),
  stargazerCountApi: z.number().int().min(0).nullable(),
  onboardingStep: z.number().int().min(PROJECT_ONBOARDING_START).max(PROJECT_ONBOARDING_DONE),
  aiGoals: z.array(z.enum(aiGoals)).nullable(),
  enrichmentPhase: z.enum(enrichmentPhases),
  mcpServerName: z.string(),
  agentClient: agentClientSchema,
  mcpServerNameChangedAt: z.iso.datetime().nullable(),
  highlightedReports: z.array(z.string()).nullable(),
  subagentToolsCheckedAt: z.iso.datetime().nullable(),
  subagentMode: z.enum(['tools', 'fallback']).nullable(),
  subagentToolsMissingAt: z.iso.datetime().nullable(),
  githubAppConnected: z.boolean(),
  lastRun: projectLastRunViewSchema.nullable(),
  limit: entitlementStatusViewSchema,
  createdAt: z.iso.datetime(),
});
export type ProjectView = z.infer<typeof projectViewSchema>;

/** `DELETE /api/projects/:slug` response (fiche 24). */
export const projectDeleteViewSchema = z.strictObject({ deleted: z.literal(true) });
export type ProjectDeleteView = z.infer<typeof projectDeleteViewSchema>;

/** `POST /api/projects/:slug/onboarding/ai-import` response (fiche 21, step 2). */
export const projectOnboardingAiImportViewSchema = z.strictObject({
  onboardingStep: z.number().int().min(PROJECT_ONBOARDING_AI_IMPORT_STEP).max(PROJECT_ONBOARDING_DONE),
  draftRevision: z.number().int().nonnegative(),
  compareRepos: z.array(compareRepoViewSchema),
});
export type ProjectOnboardingAiImportView = z.infer<typeof projectOnboardingAiImportViewSchema>;

const progressCount = z.number().int().min(0);
const progressRunStatus = z.enum(syncRunStatuses);

/**
 * `GET /api/projects/:slug/onboarding/progress` (v17, fiche 21 step 7, T21.4,
 * T21.23): first sync progress for one project, read from `sync_runs` only,
 * never from pg-boss tables.
 */
export const onboardingProgressViewSchema = z.strictObject({
  ownRepo: z.strictObject({
    projectId: z.number().int().positive(),
    fullName: z.string(),
    run: z
      .strictObject({
        status: progressRunStatus,
        done: progressCount,
        expected: progressCount.nullable(),
      })
      .nullable(),
  }),
  people: z.strictObject({ unique: progressCount, suspects: progressCount }),
  starred: z
    .strictObject({
      status: progressRunStatus,
      lotsDone: progressCount,
      lotsExpected: progressCount.nullable(),
      cost: progressCount,
      estimatedSeconds: progressCount.nullable(),
      pausedUntil: z.iso.datetime().nullable(),
    })
    .nullable(),
  lists: z.strictObject({ audience: progressCount, read: progressCount }),
  calibrationDrawn: z.boolean(),
  calibrationCount: progressCount,
  calibrationProgress: z.strictObject({
    processed: progressCount,
    enriched: progressCount,
    toReview: progressCount,
    skipped: progressCount,
    error: progressCount,
  }),
});
export type OnboardingProgressView = z.infer<typeof onboardingProgressViewSchema>;
