import {
  type AgentClient,
  type AiGoal,
  type AlertBannerView,
  type ApiTokenCreatedView,
  type ApiTokenListView,
  alertBannerViewSchema,
  apiTokenCreatedViewSchema,
  apiTokenListViewSchema,
  type BulkActionView,
  type BulkLabelInput,
  type BulkRelaunchTarget,
  type BulkRunView,
  type BulkTarget,
  bulkActionViewSchema,
  bulkRunViewSchema,
  type CalibrationView,
  type CompaniesSummaryView,
  type CompanyDetailView,
  type CompanyFactsInput,
  type CompanyListView,
  type CompareRepoListView,
  type CompareRepoView,
  type ConfigDraft,
  type ConfigDraftSavedView,
  type ConfigPublishView,
  type ConfigStateView,
  type ConfigVersionView,
  calibrationViewSchema,
  companiesSummaryViewSchema,
  companyDetailViewSchema,
  companyListViewSchema,
  compareRepoListViewSchema,
  compareRepoViewSchema,
  configDraftSavedViewSchema,
  configPublishViewSchema,
  configStateViewSchema,
  configVersionViewSchema,
  type DashboardFilter,
  type DashboardView,
  dashboardViewSchema,
  type EnrichmentScreenView,
  type EnrichmentView,
  type EntitlementStatusView,
  enrichmentScreenViewSchema,
  enrichmentViewSchema,
  entitlementStatusViewSchema,
  type FactDistribution,
  factDistributionSchema,
  type GeoView,
  type GithubAppManifestInput,
  type GithubAppsListView,
  geoViewSchema,
  githubAppsListViewSchema,
  type HighlightedReport,
  type InstallationReturnInput,
  type InvitationView,
  invitationPreviewSchema,
  invitationViewSchema,
  isEmptyDashboardFilter,
  type LabelListView,
  labelListViewSchema,
  type ManifestFormView,
  type MemberListView,
  type MemberLocale,
  type MemberRole,
  type MemberView,
  manifestFormViewSchema,
  memberListViewSchema,
  memberViewSchema,
  type OnboardingProgressView,
  type OnboardingPublishView,
  type OverlapView,
  onboardingProgressViewSchema,
  onboardingPublishViewSchema,
  overlapViewSchema,
  type PersonListView,
  type PersonView,
  type ProfileCountsView,
  type ProfileReportView,
  type ProjectDeleteView,
  type ProjectListView,
  type ProjectOnboardingAiImportView,
  type ProjectView,
  personListViewSchema,
  personViewSchema,
  profileCountsViewSchema,
  profileReportViewSchema,
  projectDeleteViewSchema,
  projectListViewSchema,
  projectOnboardingAiImportViewSchema,
  projectViewSchema,
  type RepoAudienceView,
  type RepoReportPeriod,
  type ReportPeriod,
  type RequalifyInput,
  type RequalifyView,
  type ReviewDecisionView,
  type ReviewFilter,
  type ReviewQueueView,
  repoAudienceViewSchema,
  requalifyViewSchema,
  reviewDecisionViewSchema,
  reviewQueueViewSchema,
  type SavedFilterInput,
  type SavedFilterListView,
  type SavedFilterView,
  type SettingsAboutView,
  savedFilterListViewSchema,
  savedFilterViewSchema,
  settingsAboutViewSchema,
  type TargetProfileInput,
  type TargetProfileView,
  type TokenScope,
  type TopReposView,
  type TrimExcessView,
  type TrimRunView,
  targetProfileViewSchema,
  topReposViewSchema,
  trimExcessViewSchema,
  trimRunViewSchema,
} from '@gitaudience/shared';
import type { z } from 'zod';
import type { CorrectionBody } from '../people/correction.js';
import { apiErrorOf, fetchJson } from './client.js';

/**
 * REST API calls of the v17 console, every response validated by its
 * `@gitaudience/shared` schema. Project-scoped routes live under
 * `/api/projects/:slug/...`.
 */

function projectBase(slug: string): string {
  return `/api/projects/${encodeURIComponent(slug)}`;
}

async function call<T>(
  method: string,
  path: string,
  schema: z.ZodType<T>,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  return schema.parse(await fetchJson(method, path, body, signal));
}

function read<T>(path: string, params: URLSearchParams, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  const query = params.toString();
  return call('GET', query === '' ? path : `${path}?${query}`, schema, undefined, signal);
}

function params(entries: Record<string, string | number | undefined>): URLSearchParams {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(entries)) if (value !== undefined) search.set(name, String(value));
  return search;
}

async function send(method: string, path: string, body?: unknown): Promise<void> {
  await fetchJson(method, path, body);
}

function serializedFilter(filter: DashboardFilter | undefined): string | undefined {
  return filter === undefined || isEmptyDashboardFilter(filter) ? undefined : JSON.stringify(filter);
}

export const api = {
  // Authentication (fiche 10).
  me: (): Promise<MemberView> => call('GET', '/api/auth/me', memberViewSchema),
  requestCode: (email: string, locale: MemberLocale): Promise<void> =>
    send('POST', '/api/auth/code', { email, locale }),
  verifyCode: (email: string, code: string): Promise<MemberView> =>
    call('POST', '/api/auth/verify', memberViewSchema, { email, code }),
  invitationAddress: async (token: string): Promise<string> =>
    (await call('GET', `/api/auth/invitation?token=${encodeURIComponent(token)}`, invitationPreviewSchema)).email,
  setLocale: (locale: MemberLocale | null): Promise<MemberView> =>
    call('PUT', '/api/auth/me/locale', memberViewSchema, { locale }),
  logout: (): Promise<void> => send('POST', '/api/auth/logout'),

  // Instance settings (fiches 10, 11, 22).
  about: (signal?: AbortSignal): Promise<SettingsAboutView> =>
    call('GET', '/api/settings/about', settingsAboutViewSchema, undefined, signal),
  githubApps: (signal?: AbortSignal): Promise<GithubAppsListView> =>
    call('GET', '/api/github/apps', githubAppsListViewSchema, undefined, signal),
  refreshGithubApps: (): Promise<void> => send('POST', '/api/github/apps/refresh'),
  manifestForm: (input: GithubAppManifestInput): Promise<ManifestFormView> =>
    call('POST', '/api/github/apps/manifest', manifestFormViewSchema, input),
  installationReturn: (returnTo: InstallationReturnInput['return_to']): Promise<void> =>
    send('POST', '/api/github/installation/return', { return_to: returnTo }),
  disconnectGithubApp: (id: number): Promise<void> => send('DELETE', `/api/github/apps/${id}`),
  members: (signal?: AbortSignal): Promise<MemberListView> =>
    call('GET', '/api/members', memberListViewSchema, undefined, signal),
  invite: (email: string, role: MemberRole, locale: MemberLocale): Promise<InvitationView> =>
    call('POST', '/api/members/invitations', invitationViewSchema, { email, role, locale }),
  revokeInvitation: (id: number): Promise<void> => send('DELETE', `/api/members/invitations/${id}`),
  changeRole: (id: number, role: MemberRole): Promise<void> => send('PATCH', `/api/members/${id}`, { role }),
  removeMember: (id: number): Promise<void> => send('DELETE', `/api/members/${id}`),

  // Projects (fiches 11, 21, 22, 24, 25).
  projects: (signal?: AbortSignal): Promise<ProjectListView> =>
    call('GET', '/api/projects', projectListViewSchema, undefined, signal),
  createProject: (fullName: string): Promise<ProjectView> =>
    call('POST', '/api/projects', projectViewSchema, { full_name: fullName }),
  project: (slug: string, signal?: AbortSignal): Promise<ProjectView> =>
    call('GET', projectBase(slug), projectViewSchema, undefined, signal),
  checkEntitlement: (slug: string, force = true): Promise<EntitlementStatusView> =>
    call('POST', `${projectBase(slug)}/entitlement/check`, entitlementStatusViewSchema, { force }),
  changeMcpServerName: (slug: string, name: string): Promise<ProjectView> =>
    call('PUT', `${projectBase(slug)}/mcp-server-name`, projectViewSchema, { mcp_server_name: name }),
  changeAgentClient: (slug: string, agentClient: AgentClient): Promise<ProjectView> =>
    call('PUT', `${projectBase(slug)}/agent-client`, projectViewSchema, { agent_client: agentClient }),
  changeHighlightedReports: (slug: string, reports: readonly HighlightedReport[]): Promise<ProjectView> =>
    call('PUT', `${projectBase(slug)}/highlighted-reports`, projectViewSchema, { highlighted_reports: reports }),
  changeOnboardingStep: (slug: string, step: number): Promise<ProjectView> =>
    call('PUT', `${projectBase(slug)}/onboarding-step`, projectViewSchema, { step }),
  deleteProject: (slug: string, confirmation: string): Promise<ProjectDeleteView> =>
    call('DELETE', projectBase(slug), projectDeleteViewSchema, { confirmation }),

  // Per-project onboarding (fiche 21).
  aiImportOnboarding: (
    slug: string,
    aiGoals: readonly AiGoal[],
    data: unknown,
  ): Promise<ProjectOnboardingAiImportView> =>
    call('POST', `${projectBase(slug)}/onboarding/ai-import`, projectOnboardingAiImportViewSchema, {
      ai_goals: aiGoals,
      data,
    }),
  publishOnboarding: (slug: string, draftRevision: number): Promise<OnboardingPublishView> =>
    call('POST', `${projectBase(slug)}/onboarding/publish`, onboardingPublishViewSchema, {
      draft_revision: draftRevision,
    }),
  onboardingProgress: (slug: string, signal?: AbortSignal): Promise<OnboardingProgressView> =>
    call('GET', `${projectBase(slug)}/onboarding/progress`, onboardingProgressViewSchema, undefined, signal),

  // Per-project comparison repositories & sync (fiches 11, 13, 22).
  compareRepos: (slug: string, signal?: AbortSignal): Promise<CompareRepoListView> =>
    call('GET', `${projectBase(slug)}/compare-repos`, compareRepoListViewSchema, undefined, signal),
  addCompareRepo: (slug: string, fullName: string): Promise<CompareRepoView> =>
    call('POST', `${projectBase(slug)}/compare-repos`, compareRepoViewSchema, { full_name: fullName }),
  removeCompareRepo: (slug: string, id: number): Promise<void> =>
    send('DELETE', `${projectBase(slug)}/compare-repos/${id}`),
  syncProject: (slug: string): Promise<void> => send('POST', `${projectBase(slug)}/sync`),
  alerts: (slug: string, signal?: AbortSignal): Promise<AlertBannerView> =>
    call('GET', `${projectBase(slug)}/alerts`, alertBannerViewSchema, undefined, signal),

  // Per-project configuration (fiche 16).
  config: (slug: string, signal?: AbortSignal): Promise<ConfigStateView> =>
    call('GET', `${projectBase(slug)}/config`, configStateViewSchema, undefined, signal),
  saveDraft: (slug: string, draft: ConfigDraft, draftRevision: number | null): Promise<ConfigDraftSavedView> =>
    call(
      'PUT',
      `${projectBase(slug)}/config/draft`,
      configDraftSavedViewSchema,
      draftRevision === null ? draft : { ...draft, draft_revision: draftRevision },
    ),
  saveDraftOnLeave: async (slug: string, body: string): Promise<ConfigDraftSavedView | null> => {
    try {
      const response = await fetch(`${projectBase(slug)}/config/draft`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
      });
      if (!response.ok) return null;
      const parsed = configDraftSavedViewSchema.safeParse(await response.json());
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  },
  importDraft: (slug: string, data: unknown, draftRevision: number): Promise<ConfigDraftSavedView> =>
    call('POST', `${projectBase(slug)}/config/draft/import`, configDraftSavedViewSchema, {
      draft_revision: draftRevision,
      data,
    }),
  configVersion: (slug: string, version: number, signal?: AbortSignal): Promise<ConfigVersionView> =>
    call('GET', `${projectBase(slug)}/config/versions/${version}`, configVersionViewSchema, undefined, signal),
  discardDraft: (slug: string): Promise<void> => send('DELETE', `${projectBase(slug)}/config/draft`),
  /** « Download the config » (#146): a link the browser follows, `Content-Disposition: attachment`. */
  configExportUrl: (slug: string): string => `${projectBase(slug)}/config/export`,
  publishConfig: (slug: string, draftRevision: number): Promise<ConfigPublishView> =>
    call('POST', `${projectBase(slug)}/config/publish`, configPublishViewSchema, { draft_revision: draftRevision }),
  createProfile: (slug: string, input: TargetProfileInput): Promise<TargetProfileView> =>
    call('POST', `${projectBase(slug)}/config/profiles`, targetProfileViewSchema, input),
  updateProfile: (slug: string, id: number, input: TargetProfileInput): Promise<TargetProfileView> =>
    call('PUT', `${projectBase(slug)}/config/profiles/${id}`, targetProfileViewSchema, input),
  archiveProfile: (slug: string, id: number): Promise<TargetProfileView> =>
    call('POST', `${projectBase(slug)}/config/profiles/${id}/archive`, targetProfileViewSchema),
  reactivateProfile: (slug: string, id: number): Promise<TargetProfileView> =>
    call('POST', `${projectBase(slug)}/config/profiles/${id}/reactivate`, targetProfileViewSchema),

  // Per-project MCP tokens (fiche 22).
  tokens: (slug: string, signal?: AbortSignal): Promise<ApiTokenListView> =>
    call('GET', `${projectBase(slug)}/tokens`, apiTokenListViewSchema, undefined, signal),
  createToken: (slug: string, name: string, scope: TokenScope): Promise<ApiTokenCreatedView> =>
    call('POST', `${projectBase(slug)}/tokens`, apiTokenCreatedViewSchema, { name, scope }),
  revokeToken: (slug: string, id: number): Promise<void> => send('DELETE', `${projectBase(slug)}/tokens/${id}`),

  // Per-project enrichment & E22 trim (fiches 14, 25).
  enrichment: (slug: string, signal?: AbortSignal): Promise<EnrichmentScreenView> =>
    call('GET', `${projectBase(slug)}/enrichment`, enrichmentScreenViewSchema, undefined, signal),
  launchEnrichment: (slug: string): Promise<CalibrationView> =>
    call('POST', `${projectBase(slug)}/enrichment/calibration/launch`, calibrationViewSchema),
  redrawCalibration: (slug: string): Promise<CalibrationView> =>
    call('POST', `${projectBase(slug)}/enrichment/calibration/redraw`, calibrationViewSchema),
  requalify: (slug: string, input: RequalifyInput): Promise<RequalifyView> =>
    call('POST', `${projectBase(slug)}/enrichment/requalify`, requalifyViewSchema, input),
  startTrim: (slug: string, confirmation: string): Promise<TrimExcessView> =>
    call('POST', `${projectBase(slug)}/enrichment/trim`, trimExcessViewSchema, { confirmation }),
  trimRun: (slug: string, runId: number, signal?: AbortSignal): Promise<TrimRunView> =>
    call('GET', `${projectBase(slug)}/enrichment/trim/${runId}`, trimRunViewSchema, undefined, signal),

  // Per-project stargazers list & export (fiche 19).
  people: (slug: string, query: URLSearchParams, signal?: AbortSignal): Promise<PersonListView> =>
    read(`${projectBase(slug)}/people`, query, personListViewSchema, signal),
  peopleLabels: (slug: string, signal?: AbortSignal): Promise<LabelListView> =>
    call('GET', `${projectBase(slug)}/people/labels`, labelListViewSchema, undefined, signal),
  savedFilters: (slug: string, signal?: AbortSignal): Promise<SavedFilterListView> =>
    call('GET', `${projectBase(slug)}/saved-filters`, savedFilterListViewSchema, undefined, signal),
  createSavedFilter: (slug: string, input: SavedFilterInput): Promise<SavedFilterView> =>
    call('POST', `${projectBase(slug)}/saved-filters`, savedFilterViewSchema, input),
  bulkLabel: (slug: string, input: BulkLabelInput): Promise<BulkActionView> =>
    call('POST', `${projectBase(slug)}/people/bulk/label`, bulkActionViewSchema, input),
  bulkRelaunch: (slug: string, target: BulkRelaunchTarget): Promise<BulkActionView> =>
    call('POST', `${projectBase(slug)}/people/bulk/relaunch`, bulkActionViewSchema, { target }),
  bulkSuspect: (slug: string, target: BulkTarget): Promise<BulkActionView> =>
    call('POST', `${projectBase(slug)}/people/bulk/suspect`, bulkActionViewSchema, { target }),
  bulkRun: (slug: string, runId: number, signal?: AbortSignal): Promise<BulkRunView> =>
    call('GET', `${projectBase(slug)}/people/bulk/${runId}`, bulkRunViewSchema, undefined, signal),
  exportCsv: async (href: string, signal?: AbortSignal): Promise<Blob> => {
    const response = await fetch(href, { credentials: 'same-origin', ...(signal === undefined ? {} : { signal }) });
    if (!response.ok) {
      const text = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      throw apiErrorOf(response.status, body);
    }
    return response.blob();
  },

  // Per-project reports (fiche 18).
  dashboard: (
    slug: string,
    period: ReportPeriod,
    filter?: DashboardFilter,
    signal?: AbortSignal,
  ): Promise<DashboardView> =>
    read(
      `${projectBase(slug)}/reports/dashboard`,
      params({ period, filter: serializedFilter(filter) }),
      dashboardViewSchema,
      signal,
    ),
  factReport: (
    slug: string,
    fact: string,
    options: { repo?: number; filter?: DashboardFilter; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<FactDistribution> =>
    read(
      `${projectBase(slug)}/reports/fact`,
      params({ fact, repo: options.repo, filter: serializedFilter(options.filter), limit: options.limit }),
      factDistributionSchema,
      signal,
    ),
  repoReport: (
    slug: string,
    repo: number | undefined,
    period: RepoReportPeriod,
    signal?: AbortSignal,
  ): Promise<RepoAudienceView> =>
    read(`${projectBase(slug)}/reports/repo`, params({ repo, period }), repoAudienceViewSchema, signal),
  overlapReport: (
    slug: string,
    query: { repos: readonly number[]; selected?: number | 'all' },
    signal?: AbortSignal,
  ): Promise<OverlapView> =>
    read(
      `${projectBase(slug)}/reports/overlap`,
      params({
        repos: query.repos.length === 0 ? undefined : query.repos.join(','),
        selected: query.selected,
      }),
      overlapViewSchema,
      signal,
    ),
  topRepos: (slug: string, signal?: AbortSignal): Promise<TopReposView> =>
    read(`${projectBase(slug)}/reports/top-repos`, new URLSearchParams(), topReposViewSchema, signal),
  geoReport: (slug: string, filter?: DashboardFilter, signal?: AbortSignal): Promise<GeoView> =>
    read(`${projectBase(slug)}/reports/geo`, params({ filter: serializedFilter(filter) }), geoViewSchema, signal),
  profileCounts: (slug: string, signal?: AbortSignal): Promise<ProfileCountsView> =>
    read(`${projectBase(slug)}/reports/profiles`, new URLSearchParams(), profileCountsViewSchema, signal),
  profileDetail: (slug: string, profileId: number, signal?: AbortSignal): Promise<ProfileReportView> =>
    call('GET', `${projectBase(slug)}/reports/profiles/${profileId}`, profileReportViewSchema, undefined, signal),

  // Per-project companies (fiche 17).
  companies: (slug: string, query: URLSearchParams, signal?: AbortSignal): Promise<CompanyListView> =>
    read(`${projectBase(slug)}/companies`, query, companyListViewSchema, signal),
  companiesSummary: (slug: string, signal?: AbortSignal): Promise<CompaniesSummaryView> =>
    read(`${projectBase(slug)}/companies/summary`, new URLSearchParams(), companiesSummaryViewSchema, signal),
  company: (slug: string, key: string, repo: number | undefined, signal?: AbortSignal): Promise<CompanyDetailView> =>
    read(
      `${projectBase(slug)}/companies/${encodeURIComponent(key)}`,
      params({ repo }),
      companyDetailViewSchema,
      signal,
    ),

  // Per-project stargazer profile (fiche 20).
  person: (slug: string, id: number, signal?: AbortSignal): Promise<PersonView> =>
    call('GET', `${projectBase(slug)}/people/${id}`, personViewSchema, undefined, signal),
  correctPerson: (
    slug: string,
    id: number,
    field: string,
    body: CorrectionBody | CompanyFactsInput,
  ): Promise<PersonView> =>
    call('PUT', `${projectBase(slug)}/people/${id}/overrides/${encodeURIComponent(field)}`, personViewSchema, body),
  removeCorrection: (slug: string, id: number, field: string): Promise<PersonView> =>
    call('DELETE', `${projectBase(slug)}/people/${id}/overrides/${encodeURIComponent(field)}`, personViewSchema),
  removeEmail: (slug: string, id: number, email: string): Promise<PersonView> =>
    call('POST', `${projectBase(slug)}/people/${id}/emails/remove`, personViewSchema, { email }),
  saveNote: (slug: string, id: number, body: string): Promise<PersonView> =>
    call('PUT', `${projectBase(slug)}/people/${id}/notes`, personViewSchema, { body }),
  addLabel: (slug: string, id: number, label: string): Promise<PersonView> =>
    call('POST', `${projectBase(slug)}/people/${id}/labels`, personViewSchema, { label }),
  removeLabel: (slug: string, id: number, labelId: string): Promise<PersonView> =>
    call('DELETE', `${projectBase(slug)}/people/${id}/labels?labelId=${encodeURIComponent(labelId)}`, personViewSchema),
  relaunchPerson: (slug: string, id: number): Promise<PersonView> =>
    call('POST', `${projectBase(slug)}/people/${id}/relaunch`, personViewSchema),
  suspectPerson: (slug: string, id: number, value: boolean | null): Promise<PersonView> =>
    call('PUT', `${projectBase(slug)}/people/${id}/suspect`, personViewSchema, { value }),
  deletePerson: (slug: string, id: number, confirmation: string): Promise<void> =>
    send('DELETE', `${projectBase(slug)}/people/${id}`, { confirmation }),

  // Per-project review queue (fiche 15).
  reviewQueue: (slug: string, filter: ReviewFilter, page: number, signal?: AbortSignal): Promise<ReviewQueueView> =>
    call('GET', `${projectBase(slug)}/review?filter=${filter}&page=${page}`, reviewQueueViewSchema, undefined, signal),
  enrichmentCase: (slug: string, id: number, signal?: AbortSignal): Promise<EnrichmentView> =>
    call('GET', `${projectBase(slug)}/enrichments/${id}`, enrichmentViewSchema, undefined, signal),
  reviewDecision: (
    slug: string,
    enrichmentId: number,
    decision: 'validate' | 'hide' | 'relaunch',
  ): Promise<ReviewDecisionView> =>
    call('POST', `${projectBase(slug)}/enrichments/${enrichmentId}/${decision}`, reviewDecisionViewSchema),
};

export type Api = typeof api;
