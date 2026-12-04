import { Trans } from '@lingui/react/macro';
import { type QueryClient, useQuery } from '@tanstack/react-query';
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Navigate,
  Outlet,
  redirect,
  useParams,
} from '@tanstack/react-router';
import { Skeleton } from 'antd';
import { useCallback } from 'react';
import { ApiError, errorMessage } from './api/client.js';
import type { api } from './api/v17.js';
import { applyMemberLocale, currentLocaleChoiceVersion, meQuery, shouldApplyFetchedLocale } from './auth/session.js';
import { type CompaniesSearch, validateCompaniesSearch } from './companies/search.js';
import { card, h1, h2, muted, pageShell } from './components/ui.js';
import { installedReturn } from './github/installPending.js';
import { AppShell } from './pages/AppShell.js';
import { CompaniesPage } from './pages/companies/CompaniesPage.js';
import { EnrichmentPage } from './pages/enrichment/EnrichmentPage.js';
import { InstructionsPage } from './pages/instructions/InstructionsPage.js';
import { LoginPage, type LoginSearch } from './pages/LoginPage.js';
import { NewProjectPage } from './pages/onboarding/NewProjectPage.js';
import { ProjectOnboardingPage } from './pages/onboarding/ProjectOnboardingPage.js';
import { ProjectLayout } from './pages/ProjectLayout.js';
import { PersonPage } from './pages/people/PersonPage.js';
import { ReviewPage } from './pages/people/ReviewPage.js';
import { StargazersPage } from './pages/people/StargazersPage.js';
import { useDates } from './pages/people/ui.js';
import { DashboardPage } from './pages/reports/DashboardPage.js';
import { OverlapPage } from './pages/reports/OverlapPage.js';
import { ProfilePage, ProfilesIndexRedirect } from './pages/reports/ProfilePage.js';
import { Spin } from './pages/reports/ui.js';
import { SettingsCompetitorsPage } from './pages/settings/SettingsCompetitorsPage.js';
import { SettingsGeneralPage } from './pages/settings/SettingsGeneralPage.js';
import { SettingsGithubPage } from './pages/settings/SettingsGithubPage.js';
import { SettingsMcpPage } from './pages/settings/SettingsMcpPage.js';
import { SettingsProfilesPage } from './pages/settings/SettingsProfilesPage.js';
import { SettingsUsersPage } from './pages/settings/SettingsUsersPage.js';
import { type ListSearch, validateListSearch } from './people/list.js';
import { projectsQuery } from './projects/queries.js';
import { rootDestination, settingsProject } from './projects/tabs.js';
import { type DashboardSearch, validateDashboardSearch } from './reports/dashboard.js';
import { type OverlapSearch, validateOverlapSearch } from './reports/overlap.js';
import { type ProfilePageSearch, parseProfileIdParam, validateProfilePageSearch } from './reports/profile-page.js';

interface RouterContext {
  queryClient: QueryClient;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' && value.length <= 200 ? value : undefined;
}

async function sessionRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) throw redirect({ to: '/login' });
    throw error;
  }
}

async function sessionMember(queryClient: QueryClient) {
  const versionBefore = currentLocaleChoiceVersion();
  const member = await sessionRead(() => queryClient.fetchQuery({ ...meQuery, staleTime: 0 }));
  if (shouldApplyFetchedLocale(versionBefore)) {
    applyMemberLocale(member);
    return member;
  }
  return queryClient.getQueryData(meQuery.queryKey) ?? member;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: Outlet,
  notFoundComponent: () => <Navigate to="/" />,
});

// ---------- Public login ----------

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  validateSearch: (search: Record<string, unknown>): LoginSearch => {
    const invitation = optionalText(search.invitation);
    const error = optionalText(search.error);
    return { ...(invitation === undefined ? {} : { invitation }), ...(error === undefined ? {} : { error }) };
  },
  component: function Login() {
    const search = loginRoute.useSearch();
    return <LoginPage inviteToken={search.invitation} error={search.error} />;
  },
});

// ---------- Full-screen owner onboarding (steps 1..8) ----------

interface GithubReturnSearch {
  error?: string;
  installed?: true;
}

function validateGithubReturnSearch(search: Record<string, unknown>): GithubReturnSearch {
  const error = optionalText(search.error);
  const installed = installedReturn(search.installed);
  return { ...(error === undefined ? {} : { error }), ...(installed ? { installed: true as const } : {}) };
}

const newProjectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/projects/new',
  validateSearch: validateGithubReturnSearch,
  beforeLoad: async ({ context }) => {
    const member = await sessionMember(context.queryClient);
    if (member === null || member.role !== 'owner') throw redirect({ to: '/' });
  },
  component: function NewProject() {
    const search = newProjectRoute.useSearch();
    return <NewProjectPage installed={search.installed} error={search.error} />;
  },
});

const projectOnboardingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/p/$slug/onboarding',
  beforeLoad: async ({ context }) => {
    const member = await sessionMember(context.queryClient);
    if (member === null || member.role !== 'owner') throw redirect({ to: '/' });
  },
  component: function ProjectOnboarding() {
    const { slug } = projectOnboardingRoute.useParams();
    return <ProjectOnboardingPage slug={slug} />;
  },
});

// ---------- Authenticated application shell ----------

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'app',
  beforeLoad: async ({ context }) => {
    const member = await sessionMember(context.queryClient);
    return { member };
  },
  component: AppShell,
});

/** Root `/` resolves to the first project, `/projects/new`, onboarding, or member waiting screen. */
function HomeRedirect() {
  const me = useQuery(meQuery);
  const projects = useQuery(projectsQuery);
  const { locale } = useDates();
  if (projects.isError && projects.error instanceof ApiError && projects.error.code === 'demo_preparing') {
    return (
      <main className="flex min-h-[600px] flex-1 items-center justify-center px-8 pt-6 pb-10">
        <section role="status" className={`${card} flex max-w-[420px] flex-col items-center gap-2.5 p-7 text-center`}>
          <Spin size={22} />
          <h1 className={h1}>
            <Trans>The demo is being prepared</Trans>
          </h1>
          <span className={muted}>{errorMessage(projects.error, locale)}</span>
        </section>
      </main>
    );
  }
  if (me.data === undefined || projects.data === undefined) {
    return (
      <main className={pageShell}>
        <Skeleton active />
      </main>
    );
  }
  const dest = rootDestination(me.data?.role ?? null, projects.data.projects);
  switch (dest.kind) {
    case 'new-project':
      return <Navigate to="/projects/new" replace />;
    case 'onboarding':
      return <Navigate to="/p/$slug/onboarding" params={{ slug: dest.slug }} replace />;
    case 'dashboard':
      return <Navigate to="/p/$slug" params={{ slug: dest.slug }} replace />;
    case 'member-waiting':
      return (
        <main className={pageShell}>
          <section className={`${card} flex max-w-[520px] flex-col gap-2 p-6`}>
            <h1 className={h2}>
              <Trans>No project is ready yet</Trans>
            </h1>
            <span className={muted}>
              <Trans>
                An instance owner needs to connect a GitHub repository and finish setting up the first project before
                you can explore the audience.
              </Trans>
            </span>
          </section>
        </main>
      );
  }
}

const homeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/',
  beforeLoad: async ({ context }) => {
    const member = await sessionMember(context.queryClient);
    let projects: Awaited<ReturnType<typeof api.projects>>['projects'];
    try {
      projects = (await context.queryClient.fetchQuery({ ...projectsQuery, staleTime: 0 })).projects;
    } catch (error) {
      if (error instanceof ApiError && error.code === 'demo_preparing') return;
      throw error;
    }
    const dest = rootDestination(member?.role ?? null, projects);
    if (dest.kind === 'new-project') throw redirect({ to: '/projects/new', replace: true });
    if (dest.kind === 'onboarding') {
      throw redirect({ to: '/p/$slug/onboarding', params: { slug: dest.slug }, replace: true });
    }
    if (dest.kind === 'dashboard') {
      throw redirect({ to: '/p/$slug', params: { slug: dest.slug }, replace: true });
    }
  },
  component: HomeRedirect,
});

// ---------- Instance settings (never blocked by a project's free-tier limit) ----------

/** `/settings`: the General section of the first finished project that is not blocked, else GitHub Apps. */
function SettingsIndexRedirect() {
  const projectsRead = useQuery(projectsQuery);
  if (projectsRead.isPending) return null;
  const project = settingsProject(projectsRead.data?.projects ?? []);
  return project === null ? (
    <Navigate to="/settings/github" replace />
  ) : (
    <Navigate to="/p/$slug/settings/general" params={{ slug: project.slug }} replace />
  );
}

const settingsIndexRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings',
  component: SettingsIndexRedirect,
});

const settingsGithubRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings/github',
  validateSearch: validateGithubReturnSearch,
  component: function SettingsGithub() {
    const search = settingsGithubRoute.useSearch();
    return <SettingsGithubPage installed={search.installed} error={search.error} />;
  },
});

const settingsUsersRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings/users',
  component: SettingsUsersPage,
});

// Former addresses (Réglages v2): Members became Users, About was removed.
const settingsMembersRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings/members',
  component: () => <Navigate to="/settings/users" replace />,
});

const settingsAboutRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings/about',
  component: () => <Navigate to="/settings" replace />,
});

// ---------- Project-scoped routes (`/p/$slug/*`) ----------

const projectRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/p/$slug',
  component: ProjectLayout,
});

const projectDashboardRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/',
  validateSearch: (search: Record<string, unknown>): DashboardSearch => validateDashboardSearch(search),
  component: function ProjectDashboard() {
    const search = projectDashboardRoute.useSearch();
    const navigate = projectDashboardRoute.useNavigate();
    const onSearch = useCallback(
      (next: DashboardSearch, options?: { replace?: boolean }) =>
        void navigate({ search: next, replace: options?.replace === true, resetScroll: false }),
      [navigate],
    );
    return <DashboardPage search={search} onSearch={onSearch} />;
  },
});

const projectProfilesIndexRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/profiles',
  component: ProfilesIndexRedirect,
});

const projectProfileRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/profiles/$profileId',
  validateSearch: (search: Record<string, unknown>): ProfilePageSearch => validateProfilePageSearch(search),
  component: function ProjectProfile() {
    const { slug, profileId: rawId } = projectProfileRoute.useParams();
    const profileId = parseProfileIdParam(rawId);
    const search = projectProfileRoute.useSearch();
    const navigate = projectProfileRoute.useNavigate();
    const onSearch = useCallback(
      (next: ProfilePageSearch, options?: { replace?: boolean }) =>
        void navigate({ search: next, replace: options?.replace === true, resetScroll: false }),
      [navigate],
    );
    if (profileId === null) {
      return <Navigate to="/p/$slug" params={{ slug }} replace />;
    }
    return <ProfilePage key={`${slug}:${profileId}`} profileId={profileId} search={search} onSearch={onSearch} />;
  },
});

const projectReposRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/repos',
  // Ancienne page « Audience par repo » : ses cartes sont sur le tableau de bord.
  component: function ProjectOwnRepo() {
    const { slug } = projectReposRoute.useParams();
    return <Navigate to="/p/$slug" params={{ slug }} />;
  },
});

const projectCompareRepoRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/repos/$repoId',
  component: function ProjectCompareRepo() {
    // Ancien portrait d'un repo de comparaison : tout ce qui touche aux concurrents est sur Overlap.
    const { slug } = projectCompareRepoRoute.useParams();
    return <Navigate to="/p/$slug/overlap" params={{ slug }} />;
  },
});

const projectOverlapRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/overlap',
  validateSearch: (search: Record<string, unknown>): OverlapSearch => validateOverlapSearch(search),
  component: function ProjectOverlap() {
    const { slug } = projectOverlapRoute.useParams();
    const search = projectOverlapRoute.useSearch();
    const navigate = projectOverlapRoute.useNavigate();
    const onSearch = useCallback(
      (next: OverlapSearch) => void navigate({ search: next, replace: true, resetScroll: false }),
      [navigate],
    );
    return <OverlapPage key={slug} search={search} onSearch={onSearch} />;
  },
});

const projectGeoRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/geo',
  // Ancienne page « Géographie » : ses cartes sont sur le tableau de bord.
  component: function ProjectGeo() {
    const { slug } = projectGeoRoute.useParams();
    return <Navigate to="/p/$slug" params={{ slug }} />;
  },
});

const projectCompaniesRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/companies',
  validateSearch: (search: Record<string, unknown>): CompaniesSearch => validateCompaniesSearch(search),
  component: function ProjectCompaniesLayout() {
    const search = projectCompaniesRoute.useSearch();
    const params = useParams({ strict: false });
    const companyKey = typeof params.companyKey === 'string' ? params.companyKey : undefined;
    return (
      <>
        <CompaniesPage search={search} companyKey={companyKey} />
        <Outlet />
      </>
    );
  },
});

const projectCompaniesIndexRoute = createRoute({
  getParentRoute: () => projectCompaniesRoute,
  path: '/',
  component: () => null,
});

const projectCompanyRoute = createRoute({
  getParentRoute: () => projectCompaniesRoute,
  path: '$companyKey',
  component: () => null,
});

const projectStargazersRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/stargazers',
  validateSearch: (search: Record<string, unknown>): ListSearch => validateListSearch(search),
  component: function ProjectStargazers() {
    const search = projectStargazersRoute.useSearch();
    const navigate = projectStargazersRoute.useNavigate();
    const onSearch = useCallback((next: ListSearch) => void navigate({ search: next }), [navigate]);
    return <StargazersPage search={search} onSearch={onSearch} />;
  },
});

const projectPersonRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/people/$personId',
  component: function ProjectPerson() {
    const { slug, personId } = projectPersonRoute.useParams();
    const id = Number(personId);
    return Number.isInteger(id) && id > 0 && id <= 2_147_483_647 ? (
      <PersonPage key={id} personId={id} />
    ) : (
      <Navigate to="/p/$slug/stargazers" params={{ slug }} />
    );
  },
});

const projectReviewRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/review',
  validateSearch: (search: Record<string, unknown>): { case?: number } => {
    const id = typeof search.case === 'string' ? Number(search.case) : search.case;
    return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? { case: id } : {};
  },
  component: function ProjectReview() {
    const search = projectReviewRoute.useSearch();
    return <ReviewPage key={search.case ?? 0} {...(search.case === undefined ? {} : { focus: search.case })} />;
  },
});

const projectEnrichmentRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/enrichment',
  component: EnrichmentPage,
});

// Agent instructions moved into the settings (Réglages v2).
const projectInstructionsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/instructions',
  component: function ProjectInstructionsRedirect() {
    const { slug } = projectInstructionsRoute.useParams();
    return <Navigate to="/p/$slug/settings/instructions" params={{ slug }} replace />;
  },
});

const projectSettingsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/settings',
  component: Outlet,
});

const projectSettingsIndexRoute = createRoute({
  getParentRoute: () => projectSettingsRoute,
  path: '/',
  component: function ProjectSettingsIndex() {
    const { slug } = projectSettingsIndexRoute.useParams();
    return <Navigate to="/p/$slug/settings/general" params={{ slug }} replace />;
  },
});

const projectSettingsGeneralRoute = createRoute({
  getParentRoute: () => projectSettingsRoute,
  path: '/general',
  component: SettingsGeneralPage,
});

const projectSettingsUsersRoute = createRoute({
  getParentRoute: () => projectSettingsRoute,
  path: '/users',
  component: SettingsUsersPage,
});

const projectSettingsInstructionsRoute = createRoute({
  getParentRoute: () => projectSettingsRoute,
  path: '/instructions',
  component: InstructionsPage,
});

const projectSettingsProfilesRoute = createRoute({
  getParentRoute: () => projectSettingsRoute,
  path: '/profiles',
  component: SettingsProfilesPage,
});

const projectSettingsCompetitorsRoute = createRoute({
  getParentRoute: () => projectSettingsRoute,
  path: '/competitors',
  component: SettingsCompetitorsPage,
});

const projectSettingsMcpRoute = createRoute({
  getParentRoute: () => projectSettingsRoute,
  path: '/mcp',
  component: SettingsMcpPage,
});

const projectSettingsGithubRoute = createRoute({
  getParentRoute: () => projectSettingsRoute,
  path: '/github',
  validateSearch: validateGithubReturnSearch,
  component: function ProjectSettingsGithub() {
    const search = projectSettingsGithubRoute.useSearch();
    return <SettingsGithubPage installed={search.installed} error={search.error} />;
  },
});

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree: rootRoute.addChildren([
      appRoute.addChildren([
        homeRoute,
        settingsIndexRoute,
        settingsGithubRoute,
        settingsUsersRoute,
        settingsMembersRoute,
        settingsAboutRoute,
        projectRoute.addChildren([
          projectDashboardRoute,
          projectProfilesIndexRoute,
          projectProfileRoute,
          projectReposRoute,
          projectCompareRepoRoute,
          projectOverlapRoute,
          projectGeoRoute,
          projectCompaniesRoute.addChildren([projectCompaniesIndexRoute, projectCompanyRoute]),
          projectStargazersRoute,
          projectPersonRoute,
          projectReviewRoute,
          projectEnrichmentRoute,
          projectInstructionsRoute,
          projectSettingsRoute.addChildren([
            projectSettingsIndexRoute,
            projectSettingsGeneralRoute,
            projectSettingsUsersRoute,
            projectSettingsInstructionsRoute,
            projectSettingsProfilesRoute,
            projectSettingsCompetitorsRoute,
            projectSettingsMcpRoute,
            projectSettingsGithubRoute,
          ]),
        ]),
      ]),
      loginRoute,
      newProjectRoute,
      projectOnboardingRoute,
    ]),
    context: { queryClient },
    defaultPreload: false,
  });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
