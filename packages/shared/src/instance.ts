import { z } from 'zod';
import { fixtureMarkerSchema } from './fixtures.js';
import { CONFIG_KEY_PATTERN } from './keys.js';
import {
  PROJECT_MCP_SERVER_NAME_PATTERN,
  PROJECT_ONBOARDING_DONE,
  PROJECT_ONBOARDING_PUBLISHED_STEP,
  PROJECT_ONBOARDING_START,
  projectMcpServerNameSchema,
} from './projects.js';

/**
 * Instance and settings (fiche 22, model §2.1): the installed version, the
 * update-check gate (`RELEASE_CHECK_ENABLED`, #153) and the marker of
 * fictitious data (fiche 23). Shared by the api and the console.
 */

/** The official source repository. */
export const OFFICIAL_REPOSITORY = 'Notifuse/gitaudience';
export const OFFICIAL_SOURCE_URL = `https://github.com/${OFFICIAL_REPOSITORY}`;

/**
 * The steps of the onboarding (fiche 21, model §2.1, v17 #112, #123): 8 steps
 * (step 1 on `/projects/new`, steps 2..8 on `/p/:slug/onboarding`), and 9 once
 * finished (`ONBOARDING_DONE = 9`).
 */
export const ONBOARDING_DONE = PROJECT_ONBOARDING_DONE;

/**
 * The access rule of the console (fiches 16 and 21, #112, #123): until the
 * project onboarding is finished, an owner is led back to it, so that Consignes
 * opens only once `onboarding_step = 9`, always with a published version. A
 * member never sees the onboarding (T21.5).
 */
export function leadsToOnboarding(input: { role: 'owner' | 'member'; onboardingStep: number }): boolean {
  return input.role === 'owner' && input.onboardingStep < ONBOARDING_DONE;
}

/** The name of the MCP server by default (model §2.1, #108). */
export const DEFAULT_MCP_SERVER_NAME = 'gitaudience';

/**
 * `projects.mcp_server_name` (model §2.1, fiche 22 & 24, v17 #108, #117): the
 * name in `claude mcp add` and in `<mcp_server_name>-{crawler,decider}.md`. A
 * letter or a digit, then letters, digits, `_` or `-`, 56 characters at most
 * (leaving room for `-crawler` / `-decider` <= 64), and never `__`.
 */
export const MCP_SERVER_NAME_PATTERN = PROJECT_MCP_SERVER_NAME_PATTERN;

export const mcpServerNameSchema = projectMcpServerNameSchema;

/** `PUT /api/projects/:slug/mcp-server-name` (owner, `administer`, fiche 22). */
export const mcpServerNameChangeSchema = z.strictObject({ mcp_server_name: mcpServerNameSchema });
export type McpServerNameChange = z.infer<typeof mcpServerNameChangeSchema>;

/** The cards of the dashboard that are not a fact (model §2.1, #111, #128). */
export const highlightedReportKinds = ['overlap', 'companies'] as const;

/** A highlighted report: one of the cards above, or `fact:<key>` with a key of the pattern of the model §4.8. */
export const highlightedReportSchema = z.union([
  z.enum(highlightedReportKinds),
  z.templateLiteral(['fact:', z.string().regex(CONFIG_KEY_PATTERN)]),
]);
export type HighlightedReport = z.infer<typeof highlightedReportSchema>;

/** The most highlighted reports: the 30 facts and the two built-in cards (fiche 22, #128). */
export const HIGHLIGHTED_REPORTS_MAX = 32;

/**
 * `projects.highlighted_reports` (model §2.1, fiche 22, #111): an ordered
 * list, each key at most once; the empty list is kept. A `fact:` key of a
 * fact absent from the published configuration is accepted (and ignored when
 * read): the route checks the shape only.
 */
export const highlightedReportsSchema = z
  .array(highlightedReportSchema)
  .max(HIGHLIGHTED_REPORTS_MAX)
  .refine((reports) => new Set(reports).size === reports.length, 'each report at most once');

/** `PUT /api/projects/:slug/highlighted-reports` (owner, `configure`, fiche 22). */
export const highlightedReportsChangeSchema = z.strictObject({ highlighted_reports: highlightedReportsSchema });
export type HighlightedReportsChange = z.infer<typeof highlightedReportsChangeSchema>;

/**
 * `GET /api/settings/about` (`read`): the installed version, whether this
 * session should query `check.gitaudience.com/v1/updates` (`owner` only,
 * `RELEASE_CHECK_ENABLED=true`, never in `DEMO_MODE`), and the fixture marker
 * (fiche 22, #122, #131, #153).
 */
export const settingsAboutViewSchema = z.strictObject({
  version: z.string(),
  checkForUpdates: z.boolean(),
  /** The marker of fictitious data (fiche 23), null on a real instance. */
  fixture: fixtureMarkerSchema.nullable(),
});
export type SettingsAboutView = z.infer<typeof settingsAboutViewSchema>;

/**
 * Body of `PUT /api/projects/:slug/onboarding-step` (fiche 21, #112, #123):
 * « Continuer » of a step writes the next one, opening the dashboard from calibration writes 9 (`ONBOARDING_DONE`).
 */
export const onboardingStepChangeSchema = z.strictObject({ step: z.number().int().min(1).max(ONBOARDING_DONE) });
export type OnboardingStepChange = z.infer<typeof onboardingStepChangeSchema>;

/**
 * The step the publication of step 6 writes (fiche 21, v17 #110, #112, #123):
 * `PUT /api/projects/:slug/onboarding-step` never writes 7 directly, writes 8
 * for older clients once calibration is valid, and writes 9 (`ONBOARDING_DONE`) directly from calibration or from legacy step 8.
 */
export const ONBOARDING_PUBLISHED_STEP = PROJECT_ONBOARDING_PUBLISHED_STEP;

/** `POST /api/projects/:slug/onboarding/publish` (fiche 21, #110, #123): the revision of the draft the console read or wrote last. */
export const onboardingPublishInputSchema = z.strictObject({ draft_revision: z.number().int().nonnegative() });
export type OnboardingPublishInput = z.infer<typeof onboardingPublishInputSchema>;

/** Its answer: 201 `{version: 1, onboardingStep: 7}`, or 200 with the current values when it is replayed. */
export const onboardingPublishViewSchema = z.object({
  version: z.number().int().positive(),
  onboardingStep: z.number().int().min(PROJECT_ONBOARDING_START).max(ONBOARDING_DONE),
});
export type OnboardingPublishView = z.infer<typeof onboardingPublishViewSchema>;
