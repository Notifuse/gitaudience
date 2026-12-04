import {
  type MemberRole,
  ONBOARDING_DONE,
  type ProjectSummaryView,
  type ProjectView,
  type SettingsAboutView,
} from '@gitaudience/shared';

/**
 * Pure multi-project navigation, tab presentation, and demo detection helpers
 * (fiches 24 & 25, maquettes `E-Tabs`, `E-Sidebar`, `E-Blocage`).
 */

/** Short repository name (`owner/repo` → `repo`). */
export function projectShortName(repoFullName: string): string {
  const slash = repoFullName.indexOf('/');
  return slash >= 0 ? repoFullName.slice(slash + 1) : repoFullName;
}

/** Whether a project is still going through its 8-step onboarding (`onboardingStep < 9`). */
export function isProjectInSetup(project: Pick<ProjectSummaryView, 'onboardingStep'>): boolean {
  return project.onboardingStep < ONBOARDING_DONE;
}

export type RootDestination =
  | { kind: 'new-project' }
  | { kind: 'onboarding'; slug: string }
  | { kind: 'dashboard'; slug: string }
  | { kind: 'member-waiting' };

/**
 * Resolves `/` once `me` and `GET /api/projects` are loaded (fiches 21 & 24):
 * - Owner with 0 projects → `/projects/new`;
 * - Owner with at least one finished project → first finished project's dashboard;
 * - Owner with only unfinished projects → first project's `/p/:slug/onboarding`;
 * - Member with at least one visible (finished) project → first project's dashboard;
 * - Member with 0 visible projects → waiting screen (never `/projects/new` or onboarding).
 */
export function rootDestination(
  role: MemberRole | null,
  projects: readonly Pick<ProjectSummaryView, 'slug' | 'onboardingStep'>[],
): RootDestination {
  if (projects.length === 0) {
    return role === 'owner' ? { kind: 'new-project' } : { kind: 'member-waiting' };
  }
  const finished = projects.find((project) => project.onboardingStep >= ONBOARDING_DONE);
  if (finished !== undefined) return { kind: 'dashboard', slug: finished.slug };
  const first = projects[0];
  if (role === 'owner' && first !== undefined) return { kind: 'onboarding', slug: first.slug };
  return { kind: 'member-waiting' };
}

/**
 * Target of the sidebar "Settings" entry (`T25.10`, fiche 25 & 22):
 * - When the active project is blocked by the 500 limit, opens `/settings/github`
 *   directly (instance settings are never blocked by a project's limit).
 * - Otherwise opens `/p/:slug/settings/general` if an active finished project is open,
 *   else `/settings/github`.
 */
export function settingsDestination(activeProject: Pick<ProjectSummaryView, 'slug' | 'blockedByLimit'> | null): string {
  if (activeProject === null || activeProject.blockedByLimit) return '/settings/github';
  return `/p/${encodeURIComponent(activeProject.slug)}/settings/general`;
}

/** Project whose sections `/settings` opens: the first finished project that is not blocked by the 500 limit. */
export function settingsProject<T extends Pick<ProjectSummaryView, 'onboardingStep' | 'blockedByLimit'>>(
  projects: readonly T[],
): T | null {
  return projects.find((project) => project.onboardingStep >= ONBOARDING_DONE && !project.blockedByLimit) ?? null;
}

/**
 * Target of a project tab click (`E-Tabs`, fiche 24):
 * unfinished projects open `/p/:slug/onboarding` (owner only); finished projects
 * open `/p/:slug/`.
 */
export function projectTabDestination(
  project: Pick<ProjectSummaryView, 'slug' | 'onboardingStep'> & Partial<Pick<ProjectSummaryView, 'blockedByLimit'>>,
  currentPath?: string,
): string {
  const base = `/p/${encodeURIComponent(project.slug)}`;
  if (project.onboardingStep < ONBOARDING_DONE) return `${base}/onboarding`;
  // From a settings section, the tab opens the same section of the other project (Réglages v2), unless it is blocked.
  const section = currentPath === undefined ? null : settingsSectionOf(currentPath);
  if (section !== null && project.blockedByLimit !== true) return `${base}/settings/${section}`;
  return `${base}/`;
}

const settingsSections = ['general', 'users', 'instructions', 'competitors', 'mcp', 'github'] as const;

/** The settings section of an address (`/p/:slug/settings/<section>`, `/settings/users`, `/settings/github`), if any. */
function settingsSectionOf(path: string): (typeof settingsSections)[number] | null {
  const match = /^(?:\/p\/[^/]+)?\/settings\/([a-z]+)\/?$/.exec(path);
  const section = match?.[1];
  return settingsSections.find((candidate) => candidate === section) ?? null;
}

/**
 * Whether the instance runs in `DEMO_MODE` (`project.limit.reason === 'demo'`
 * or `about.fixture?.scenario === 'demo'`). In demo mode, `POST …/entitlement/check`
 * is never offered or called (`T25.15`, `T26.6`, fiche 25).
 */
export function isDemoMode(
  project?: Pick<ProjectView, 'limit'> | null,
  about?: Pick<SettingsAboutView, 'fixture'> | null,
): boolean {
  return project?.limit.reason === 'demo' || about?.fixture?.scenario === 'demo';
}
