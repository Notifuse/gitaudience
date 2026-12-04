import { DEMO_PROJECT_SLUG, isDemoIndexablePage, ONBOARDING_DONE } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { Button, Tooltip } from 'antd';
import {
  Blend,
  Building2,
  CircleAlert,
  LayoutGrid,
  LogOut,
  Plus,
  Settings,
  Sparkles,
  UserStar,
  Users,
} from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { ApiError } from '../api/client.js';
import { api } from '../api/v17.js';
import { beforeLeaving } from '../auth/leaveGuard.js';
import { meQuery, persistMemberLocale } from '../auth/session.js';
import { ShellBanner } from '../components/FixtureBanner.js';
import { LanguageSwitch } from '../components/LanguageSwitch.js';
import { Logo } from '../components/Logo.js';
import { pillInfo } from '../components/ui.js';
import { type ConsoleLocale, normalizeConsoleLocale } from '../i18n/locale.js';
import {
  aboutQuery,
  invalidateProjectLimit,
  isProjectLimitError,
  profilesNavQuery,
  projectQueryKey,
  projectsQuery,
  reviewQuery,
} from '../projects/queries.js';
import { isDemoMode, isProjectInSetup, projectTabDestination, settingsDestination } from '../projects/tabs.js';
import { SponsorBannerCard } from '../sponsor/SponsorBanner.js';
import { UpdateWidget } from '../updates/UpdateWidget.js';
import { useShown } from './people/ui.js';

/**
 * Coque authentifiée v17 sous le thème daisyUI « pastel » (`apps/console`, #134) :
 * - Barre latérale fixe de 248 px sur `base-100`, entrées `menu` de 36 px (active en `neutral` texte `base-100`),
 *   bannière Sponsor en pied, version seule (sans lien Code source ni langue) et déconnexion à icône seule.
 * - Barre d'onglets projets sur `base-100` (actif soulevé 48 px `base-200`, inactifs 38 px `base-300/60`),
 *   nom complet `owner/repo`, points d'état, bouton `+` (propriétaire) et sélecteur de langue à droite.
 * - Colonne principale sur `base-200` accueillant `<Outlet />` (calque relatif pour la fenêtre de limite).
 */
export function AppShell() {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const shown = useShown();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  const me = useQuery(meQuery);
  const about = useQuery(aboutQuery);
  const projectsRead = useQuery(projectsQuery);
  const projects = projectsRead.data?.projects ?? [];

  const slugMatch = pathname.match(/^\/p\/([^/]+)/);
  const activeSlug = slugMatch?.[1] === undefined ? null : decodeURIComponent(slugMatch[1]);
  const activeSummary = projects.find((project) => project.slug === activeSlug) ?? null;
  const fallbackProject = projects.find((project) => project.onboardingStep >= ONBOARDING_DONE) ?? null;
  const navProject = activeSummary ?? fallbackProject;
  const navSlug = navProject?.slug ?? null;

  const navProjectReady =
    navSlug !== null &&
    navProject !== null &&
    !navProject.blockedByLimit &&
    navProject.onboardingStep >= ONBOARDING_DONE;

  const review = useQuery({
    ...reviewQuery(navSlug ?? '', 'all', 1),
    enabled: navProjectReady,
    staleTime: 60_000,
  });
  const reviewCount = review.data?.counts.all ?? 0;

  const profilesNav = useQuery({
    ...profilesNavQuery(navSlug ?? ''),
    enabled: navProjectReady,
  });

  const handledLimitErr = useRef<unknown>(null);
  const navLimitError = [profilesNav.error, review.error].find(isProjectLimitError);
  useEffect(() => {
    if (navSlug === null || navLimitError === undefined || handledLimitErr.current === navLimitError) return;
    handledLimitErr.current = navLimitError;
    void invalidateProjectLimit(queryClient, navSlug);
  }, [navSlug, navLimitError, queryClient]);

  // 500-limit transitions: cancel in-flight profile/review queries on block and refresh on unblock (#150).
  const prevBlockedRef = useRef<{ slug: string | null; blocked: boolean }>({
    slug: navSlug,
    blocked: navProject?.blockedByLimit === true,
  });
  useEffect(() => {
    const blocked = navProject?.blockedByLimit === true;
    const prev = prevBlockedRef.current;
    prevBlockedRef.current = { slug: navSlug, blocked };
    if (navSlug === null) return;
    if (blocked) {
      void queryClient.cancelQueries({ queryKey: [...projectQueryKey(navSlug), 'reports', 'profiles'] });
      void queryClient.cancelQueries({ queryKey: [...projectQueryKey(navSlug), 'review'] });
    } else if (prev.slug === navSlug && prev.blocked && !blocked) {
      void queryClient.invalidateQueries({ queryKey: [...projectQueryKey(navSlug), 'reports', 'profiles'] });
    }
  }, [navSlug, navProject?.blockedByLimit, queryClient]);

  const leave = async () => {
    queryClient.clear();
    await navigate({ to: '/login' });
  };
  const logout = useMutation({
    mutationFn: async () => {
      await beforeLeaving();
      await api.logout();
    },
    onSuccess: leave,
    onError: async (error) => {
      if (error instanceof ApiError && error.status === 401) await leave();
    },
  });

  const isOwner = me.data?.role === 'owner';
  const isDemo = isDemoMode(null, about.data);
  const demoSlug = projects[0]?.slug ?? DEMO_PROJECT_SLUG;

  // Demo mode SEO guard (fiche 23, #80, #115, T23.15): add `<meta name="robots" content="noindex">`
  // on every screen outside the indexable allow-list and remove it on indexable report pages.
  useEffect(() => {
    const selector = 'meta[name="robots"][data-gitaudience-demo="1"]';
    const existing = document.head.querySelector<HTMLMetaElement>(selector);
    if (!isDemo || isDemoIndexablePage(pathname, demoSlug)) {
      existing?.remove();
      return;
    }
    if (existing !== null) {
      existing.content = 'noindex';
      return;
    }
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex';
    meta.setAttribute('data-gitaudience-demo', '1');
    document.head.appendChild(meta);
  }, [isDemo, pathname, demoSlug]);

  useEffect(() => {
    return () => {
      document.head.querySelector('meta[name="robots"][data-gitaudience-demo="1"]')?.remove();
    };
  }, []);

  const handleLocaleChange = (nextLocale: ConsoleLocale) => {
    persistMemberLocale(queryClient, nextLocale);
  };

  const inSettings =
    pathname.startsWith('/settings') ||
    (activeSlug !== null && pathname.startsWith(`/p/${encodeURIComponent(activeSlug)}/settings`));
  const settingsHref = settingsDestination(activeSummary ?? navProject);

  const navItemClass = (active: boolean) =>
    active
      ? 'flex h-[30px] items-center gap-2.5 rounded-field bg-primary-light px-2.5 text-body font-medium text-primary-hover no-underline shadow-[inset_2px_0_0_var(--color-primary)] hover:text-primary-hover hover:no-underline'
      : 'flex h-[30px] items-center gap-2.5 rounded-field px-2.5 text-body font-medium text-menu-ink no-underline hover:bg-menu-hover hover:text-base-content hover:no-underline';

  const navLink = (
    path: string,
    labelText: string,
    icon: ReactNode,
    active: boolean,
    badge?: ReactNode,
    disabled = false,
  ) => {
    if (disabled) {
      return (
        <span
          aria-disabled="true"
          className="flex h-[30px] cursor-not-allowed items-center gap-2.5 rounded-field px-2.5 text-body font-medium text-base-content/20"
        >
          <span className="inline-flex shrink-0 text-base-content/20">{icon}</span>
          <span className="min-w-0 flex-1 truncate">{labelText}</span>
        </span>
      );
    }
    return (
      <Link to={path} aria-current={active ? 'page' : undefined} className={navItemClass(active)}>
        <span className={active ? 'inline-flex shrink-0 text-primary' : 'inline-flex shrink-0 text-menu-icon'}>
          {icon}
        </span>
        <span className="min-w-0 flex-1 truncate">{labelText}</span>
        {badge}
      </Link>
    );
  };

  const prefix = navSlug === null ? null : `/p/${encodeURIComponent(navSlug)}`;
  const isPath = (suffix: string) => {
    if (prefix === null) return false;
    if (suffix === '/') return pathname === `${prefix}` || pathname === `${prefix}/`;
    return pathname === `${prefix}${suffix}` || pathname.startsWith(`${prefix}${suffix}/`);
  };
  const projectNavDisabled = prefix === null || navProject === null || navProject.onboardingStep < ONBOARDING_DONE;
  const navProfiles = navProjectReady ? (profilesNav.data?.profiles ?? []) : [];
  const showProfilesSection =
    navProjectReady && profilesNav.data !== undefined && (navProfiles.length > 0 || (isOwner && !isDemo));

  return (
    <div className="flex min-h-screen w-full bg-base-200 text-base-content">
      {/* Barre latérale fixe alignée sur Notifuse */}
      <aside className="sticky top-0 flex h-screen w-[248px] shrink-0 flex-col gap-3 overflow-y-auto border-0 border-r border-solid border-btn-border bg-base-100 px-2 py-4">
        <div className="flex items-center justify-between gap-2 px-3">
          <Link to="/" className="no-underline hover:no-underline">
            <Logo size={24} />
          </Link>
          {isDemo ? (
            <span className={pillInfo}>
              <Trans>Demo</Trans>
            </span>
          ) : null}
        </div>

        <nav aria-label={t`Main navigation`} className="flex flex-col gap-0.5">
          {navLink(
            prefix === null ? '/' : `${prefix}/`,
            t`Dashboard`,
            <LayoutGrid size={18} strokeWidth={1.25} aria-hidden="true" />,
            isPath('/'),
            undefined,
            projectNavDisabled,
          )}
          {showProfilesSection && prefix !== null && navSlug !== null ? (
            <div data-testid="nav-profiles-section" className="flex flex-col gap-0.5">
              {navProfiles.length === 0 ? (
                <Link
                  to="/p/$slug/settings/profiles"
                  params={{ slug: navSlug }}
                  data-testid="nav-create-profile"
                  className={navItemClass(false)}
                >
                  <span className="inline-flex shrink-0 text-menu-icon">
                    <Plus size={18} strokeWidth={1.25} aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    <Trans>Create a profile</Trans>
                  </span>
                </Link>
              ) : (
                navProfiles.map((profile) => {
                  const fullName = shown(profile.name);
                  const path = `${prefix}/profiles/${profile.profileId}`;
                  const active = pathname === path || pathname.startsWith(`${path}/`);
                  return (
                    <Tooltip key={profile.profileId} title={fullName} placement="right">
                      <Link
                        to="/p/$slug/profiles/$profileId"
                        params={{ slug: navSlug, profileId: String(profile.profileId) }}
                        aria-current={active ? 'page' : undefined}
                        aria-label={fullName}
                        data-testid={`nav-profile-${profile.profileId}`}
                        className={navItemClass(active)}
                      >
                        <span
                          className={
                            active ? 'inline-flex shrink-0 text-primary' : 'inline-flex shrink-0 text-menu-icon'
                          }
                        >
                          <UserStar size={18} strokeWidth={1.25} aria-hidden="true" />
                        </span>
                        <span className="min-w-0 flex-1 truncate">{fullName}</span>
                      </Link>
                    </Tooltip>
                  );
                })
              )}
            </div>
          ) : null}
          {navLink(
            prefix === null ? '/' : `${prefix}/overlap`,
            t`Audience overlap`,
            <Blend size={18} strokeWidth={1.25} aria-hidden="true" />,
            isPath('/overlap'),
            undefined,
            projectNavDisabled,
          )}
          {navLink(
            prefix === null ? '/' : `${prefix}/stargazers`,
            t`Stargazers`,
            <Users size={18} strokeWidth={1.25} aria-hidden="true" />,
            isPath('/stargazers') || isPath('/people'),
            undefined,
            projectNavDisabled,
          )}
          {navLink(
            prefix === null ? '/' : `${prefix}/companies`,
            t`Companies`,
            <Building2 size={18} strokeWidth={1.25} aria-hidden="true" />,
            isPath('/companies'),
            undefined,
            projectNavDisabled,
          )}
          {navLink(
            prefix === null ? '/' : `${prefix}/enrichment`,
            t`Enrichment`,
            <Sparkles size={18} strokeWidth={1.25} aria-hidden="true" />,
            isPath('/enrichment'),
            undefined,
            projectNavDisabled,
          )}
          {navLink(
            prefix === null ? '/' : `${prefix}/review`,
            t`To review`,
            <CircleAlert size={18} strokeWidth={1.25} aria-hidden="true" />,
            isPath('/review'),
            reviewCount > 0 ? (
              <span
                data-testid="nav-review-badge"
                className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-selector bg-warning-light px-2 text-caption font-medium text-warning-content tabular-nums"
              >
                {reviewCount.toLocaleString(locale)}
              </span>
            ) : undefined,
            projectNavDisabled,
          )}
          {navLink(settingsHref, t`Settings`, <Settings size={18} strokeWidth={1.25} aria-hidden="true" />, inSettings)}
        </nav>

        <div className="mt-auto flex flex-col gap-2.5 px-1 pt-2">
          <SponsorBannerCard />

          <div className="flex flex-col gap-2 pt-3">
            <UpdateWidget version={about.data?.version} checkForUpdates={about.data?.checkForUpdates === true} />

            {me.data === undefined || me.data === null ? null : (
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span className="min-w-0 flex-1 truncate text-caption text-base-content/70" title={me.data.email}>
                  {me.data.email}
                </span>
                <Tooltip title={t`Sign out`} placement="topRight">
                  <Button
                    type="text"
                    icon={<LogOut size={16} strokeWidth={1.25} aria-hidden="true" />}
                    aria-label={t`Sign out`}
                    disabled={logout.isPending}
                    onClick={() => logout.mutate()}
                    className="shrink-0"
                  />
                </Tooltip>
              </div>
            )}
          </div>
        </div>
      </aside>

      {/* Colonne principale : barre d'onglets projets + espace de travail sur base-200 */}
      <div className="flex min-w-0 flex-1 flex-col bg-base-200">
        <nav
          aria-label={t`Projects`}
          data-testid="project-tabs"
          className="flex min-h-[48px] items-end gap-1.5 overflow-x-auto bg-base-100 pr-4"
        >
          {projects.map((project) => {
            const active = project.slug === activeSlug;
            const inSetup = isProjectInSetup(project);
            const target = projectTabDestination(project, pathname);
            if (active) {
              // Onglet actif « soulevé » : même fond que le panneau (base-200), raccordé à lui.
              return (
                <Link
                  key={project.slug}
                  to={target}
                  aria-current="page"
                  data-testid={`project-tab-${project.slug}`}
                  className="flex h-[48px] shrink-0 items-center gap-2 rounded-t-box bg-base-200 px-4 text-body font-semibold text-base-content no-underline hover:text-base-content hover:no-underline"
                >
                  <span className="whitespace-nowrap">{project.repoFullName}</span>
                  {project.blockedByLimit ? (
                    <Tooltip title={t`Free limit reached`}>
                      <span
                        role="img"
                        aria-label={t`Free limit reached`}
                        className="inline-block h-2 w-2 shrink-0 rounded-full bg-warning"
                      />
                    </Tooltip>
                  ) : inSetup ? (
                    <Tooltip title={t`Setup in progress`}>
                      <span
                        role="img"
                        aria-label={t`Setup in progress`}
                        className="inline-block h-2 w-2 shrink-0 rounded-full bg-info"
                      />
                    </Tooltip>
                  ) : null}
                </Link>
              );
            }
            return (
              <Link
                key={project.slug}
                to={target}
                data-testid={`project-tab-${project.slug}`}
                className="mb-1.5 flex h-[38px] shrink-0 items-center gap-2 rounded-t-box bg-base-300/60 px-3 text-body font-medium text-base-content no-underline hover:bg-base-200 hover:text-base-content hover:no-underline"
              >
                <span className="whitespace-nowrap">{project.repoFullName}</span>
                {project.blockedByLimit ? (
                  <Tooltip title={t`Free limit reached`}>
                    <span
                      role="img"
                      aria-label={t`Free limit reached`}
                      className="inline-block h-2 w-2 shrink-0 rounded-full bg-warning"
                    />
                  </Tooltip>
                ) : inSetup ? (
                  <Tooltip title={t`Setup in progress`}>
                    <span
                      role="img"
                      aria-label={t`Setup in progress`}
                      className="inline-block h-2 w-2 shrink-0 rounded-full bg-info"
                    />
                  </Tooltip>
                ) : null}
              </Link>
            );
          })}

          {isOwner ? (
            <Link
              to="/projects/new"
              aria-label={t`Add a project`}
              title={t`Add a project`}
              data-testid="add-project-tab"
              className="mb-1.5 inline-flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-t-box border border-solid border-transparent bg-base-300/60 text-base-content no-underline transition-colors hover:border-primary hover:bg-base-200 hover:text-primary-text hover:no-underline"
            >
              <Plus size={18} strokeWidth={1.25} aria-hidden="true" />
            </Link>
          ) : null}
          {/* Sélecteur de langue en haut à droite de la barre d'onglets. */}
          <div className="mb-1.5 ml-auto flex h-[38px] shrink-0 items-center">
            <LanguageSwitch size="default" onChange={handleLocaleChange} />
          </div>
        </nav>

        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <ShellBanner
            fixture={about.data?.fixture}
            demo={isDemo}
            repo={activeSummary?.repoFullName ?? navProject?.repoFullName ?? projects[0]?.repoFullName ?? 'n8n-io/n8n'}
            locale={locale}
          />
          <Outlet />
        </div>
      </div>
    </div>
  );
}
