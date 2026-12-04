import { ONBOARDING_DONE } from '@gitaudience/shared';
import { Trans } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useParams } from '@tanstack/react-router';
import { Skeleton } from 'antd';
import { useEffect, useRef } from 'react';
import { meQuery } from '../auth/session.js';
import { card, h2, muted, pageShell } from '../components/ui.js';
import { LimitBlockingModal } from '../limit/LimitBlockingModal.js';
import { ProjectContext } from '../projects/context.js';
import { aboutQuery, projectQuery, projectsQuery } from '../projects/queries.js';
import { isDemoMode } from '../projects/tabs.js';

/**
 * Layout wrapper for `/p/$slug/*`:
 * - Loads `GET /api/projects/:slug` and provides `ProjectContext`.
 * - Redirects owners to `/p/$slug/onboarding` while `onboardingStep < 9`.
 * - Overlays `LimitBlockingModal` strictly inside the active project workspace
 *   when `project.limit.blockedByLimit === true`, keeping sidebar and project tabs usable.
 */
export function ProjectLayout() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const navigate = useNavigate();
  const me = useQuery(meQuery);
  const about = useQuery(aboutQuery);
  const projectsRead = useQuery(projectsQuery);
  const projectRead = useQuery(projectQuery(slug));
  const redirectedSlug = useRef<string | null>(null);

  const needsOnboarding =
    projectRead.data !== undefined &&
    me.data !== undefined &&
    me.data !== null &&
    me.data.role === 'owner' &&
    projectRead.data.onboardingStep < ONBOARDING_DONE;

  useEffect(() => {
    if (!needsOnboarding || projectRead.data === undefined) {
      redirectedSlug.current = null;
      return;
    }
    if (redirectedSlug.current === projectRead.data.slug) return;
    redirectedSlug.current = projectRead.data.slug;
    void navigate({ to: '/p/$slug/onboarding', params: { slug: projectRead.data.slug }, replace: true });
  }, [needsOnboarding, projectRead.data, navigate]);

  if (projectRead.isPending || me.isPending) {
    return (
      <main className={pageShell}>
        <Skeleton active />
      </main>
    );
  }

  if (projectRead.data === undefined || me.data === undefined) {
    const available = projectsRead.data?.projects ?? [];
    return (
      <main className={pageShell}>
        <section className={`${card} flex flex-col items-start gap-2.5 p-6`}>
          <h1 className={h2}>
            <Trans>Project not found</Trans>
          </h1>
          <span className={muted}>
            <Trans>This project does not exist or is no longer available.</Trans>
          </span>
          {available.length > 0 ? (
            <Link to="/p/$slug" params={{ slug: available[0]?.slug ?? '' }} className="font-medium text-primary-text">
              <Trans>Open {available[0]?.repoFullName ?? ''}</Trans> →
            </Link>
          ) : (
            <Link to="/" className="font-medium text-primary-text">
              <Trans>Back to home</Trans> →
            </Link>
          )}
        </section>
      </main>
    );
  }

  const project = projectRead.data;
  if (needsOnboarding) return null;

  const isDemo = isDemoMode(project, about.data);

  return (
    <ProjectContext.Provider
      value={{
        slug: project.slug,
        project,
        projects: projectsRead.data?.projects ?? [],
        about: about.data,
        isDemo,
      }}
    >
      <Outlet />
      {project.limit.blockedByLimit ? (
        <LimitBlockingModal
          slug={project.slug}
          repoFullName={project.repoFullName}
          limit={project.limit}
          memberRole={me.data?.role ?? 'member'}
          isDemo={isDemo}
        />
      ) : null}
    </ProjectContext.Provider>
  );
}
