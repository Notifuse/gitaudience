import { ONBOARDING_DONE } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button, Modal } from 'antd';
import { type ReactNode, useState } from 'react';
import { errorMessage } from '../../api/client.js';
import { card, h1, h2, h3, muted, pageShell, small, table } from '../../components/ui.js';
import { hasPendingDraft } from '../../config/instructions.js';
import { type ConsoleLocale, normalizeConsoleLocale } from '../../i18n/locale.js';
import { useOptionalProject } from '../../projects/context.js';
import { configQuery, projectsQuery } from '../../projects/queries.js';
import { Banner } from '../onboarding/ui.js';
import { InfoTip } from '../reports/ui.js';

export { table };
export const settingsShell = pageShell;
export const settingsCard = card;
export const sectionTitle = h3;
export const th =
  'border-0 border-b border-solid border-base-content/5 px-3 py-2 text-left text-body font-semibold text-base-content/70';
export const td = 'border-0 border-b border-solid border-base-content/5 px-3 py-2 align-middle';
export const memberRow =
  'box-border flex flex-wrap items-center justify-between gap-2 rounded-box bg-base-200 px-3.5 py-2.5';

export function consoleLocale(locale: string): ConsoleLocale {
  return normalizeConsoleLocale(locale);
}

export function useRefusal(): (error: unknown) => string {
  const { t, i18n } = useLingui();
  return (error) => errorMessage(error, consoleLocale(i18n.locale)) ?? t`Something went wrong. Try again.`;
}

export type SettingsSection = 'general' | 'users' | 'instructions' | 'profiles' | 'competitors' | 'mcp' | 'github';

const navItem =
  'flex h-[30px] items-center gap-2 rounded-field px-2.5 text-body font-medium text-menu-ink no-underline hover:bg-menu-hover hover:text-base-content hover:no-underline';
const navItemOn =
  'flex h-[30px] items-center gap-2 rounded-field bg-primary-light px-2.5 text-body font-medium text-primary-hover no-underline shadow-[inset_2px_0_0_var(--color-primary)] hover:text-primary-hover hover:no-underline';

/**
 * Settings sidebar (Réglages v2): one list without group titles. Project sections use the active project (or,
 * on `/settings/*`, the first finished project that is not blocked); Users and GitHub Apps stay in the project
 * workspace when there is one, so the project tab bar keeps showing which repository is being set up.
 */
function SettingsNav({ active }: { active: SettingsSection }) {
  const { t } = useLingui();
  const activeProject = useOptionalProject();
  const projectsRead = useQuery(projectsQuery);
  const fallback =
    (projectsRead.data?.projects ?? []).find(
      (project) => project.onboardingStep >= ONBOARDING_DONE && !project.blockedByLimit,
    ) ?? null;
  const projectSlug =
    activeProject !== null && !activeProject.project.limit.blockedByLimit
      ? activeProject.slug
      : (fallback?.slug ?? null);
  const inProject = activeProject !== null && projectSlug === activeProject.slug;
  const config = useQuery({ ...configQuery(projectSlug ?? ''), enabled: projectSlug !== null });
  // A stored draft that reads back equal to the published version is no pending draft (#142, R6).
  const hasDraft = config.data !== undefined && hasPendingDraft(config.data);
  const cls = (section: SettingsSection) => (section === active ? navItemOn : navItem);
  const current = (section: SettingsSection) => (section === active ? ('page' as const) : undefined);

  return (
    <aside className="sticky top-0 box-border flex max-h-screen w-[220px] shrink-0 flex-col gap-3.5 self-start overflow-y-auto px-2 pt-6 pb-6">
      <span className="px-2.5 text-title font-semibold text-base-content">
        <Trans>Settings</Trans>
      </span>
      <nav aria-label={t`Settings sections`} className="flex flex-col gap-0.5">
        {projectSlug === null ? null : (
          <Link
            to="/p/$slug/settings/general"
            params={{ slug: projectSlug }}
            className={cls('general')}
            aria-current={current('general')}
          >
            <Trans context="settings">General</Trans>
          </Link>
        )}
        {inProject && projectSlug !== null ? (
          <Link
            to="/p/$slug/settings/users"
            params={{ slug: projectSlug }}
            className={cls('users')}
            aria-current={current('users')}
          >
            <Trans>Users</Trans>
          </Link>
        ) : (
          <Link to="/settings/users" className={cls('users')} aria-current={current('users')}>
            <Trans>Users</Trans>
          </Link>
        )}
        {projectSlug === null ? null : (
          <>
            <Link
              to="/p/$slug/settings/instructions"
              params={{ slug: projectSlug }}
              className={cls('instructions')}
              aria-current={current('instructions')}
            >
              <span className="min-w-0 flex-1 truncate">
                <Trans>Agent instructions</Trans>
              </span>
              {hasDraft ? (
                <span className="rounded-selector bg-warning-light px-1.5 text-caption font-medium text-warning-content">
                  <Trans context="instructions">Draft</Trans>
                </span>
              ) : null}
            </Link>
            <Link
              to="/p/$slug/settings/profiles"
              params={{ slug: projectSlug }}
              className={cls('profiles')}
              aria-current={current('profiles')}
            >
              <Trans>Target profiles</Trans>
            </Link>
            <Link
              to="/p/$slug/settings/competitors"
              params={{ slug: projectSlug }}
              className={cls('competitors')}
              aria-current={current('competitors')}
            >
              <Trans>Compared repos</Trans>
            </Link>
            <Link
              to="/p/$slug/settings/mcp"
              params={{ slug: projectSlug }}
              className={cls('mcp')}
              aria-current={current('mcp')}
            >
              <Trans>MCP agent</Trans>
            </Link>
          </>
        )}
        {inProject && projectSlug !== null ? (
          <Link
            to="/p/$slug/settings/github"
            params={{ slug: projectSlug }}
            className={cls('github')}
            aria-current={current('github')}
          >
            <Trans>GitHub Apps</Trans>
          </Link>
        ) : (
          <Link to="/settings/github" className={cls('github')} aria-current={current('github')}>
            <Trans>GitHub Apps</Trans>
          </Link>
        )}
      </nav>
    </aside>
  );
}

/** Settings screen: the settings sidebar, then the section itself. */
export function SettingsLayout({ active, children }: { active: SettingsSection; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 items-stretch">
      <SettingsNav active={active} />
      <div className="min-w-0 flex-1 border-0 border-l-[0.5px] border-solid border-btn-border">{children}</div>
    </div>
  );
}

/** Title of a settings section, its one-line subtitle and the actions on its right. */
export function SettingsPageHeader({
  title,
  subtitle,
  actions,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <h1 className={h1}>{title}</h1>
        {subtitle === undefined ? null : <span className={muted}>{subtitle}</span>}
      </div>
      {actions === undefined ? null : <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Title of a settings box; its description goes in an « i » tooltip next to it. */
export function SettingsBoxTitle({
  title,
  description,
  aside,
}: {
  title: ReactNode;
  description?: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <h2 className={sectionTitle}>{title}</h2>
        {description === undefined ? null : <InfoTip>{description}</InfoTip>}
      </div>
      {aside === undefined ? null : <div className="flex flex-wrap items-center gap-2">{aside}</div>}
    </div>
  );
}

export function ConfirmDialog({
  title,
  lines,
  action,
  onConfirm,
  onClose,
}: {
  title: string;
  lines: ReactNode[];
  action: string;
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
}) {
  const refusal = useRefusal();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const confirm = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await onConfirm();
      onClose();
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open width={480} title={<h2 className={h2}>{title}</h2>} onCancel={onClose} footer={null} destroyOnHidden>
      <div className="flex flex-col gap-3">
        {lines.map((line, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed lines for dialog
          <span key={index} className={muted}>
            {line}
          </span>
        ))}
        {failure === null ? null : (
          <Banner kind="warn">
            <span className={small}>{refusal(failure)}</span>
          </Banner>
        )}
        <span className="flex justify-end gap-2">
          <Button onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
          <Button type="primary" danger loading={busy} onClick={() => void confirm()}>
            {action}
          </Button>
        </span>
      </div>
    </Modal>
  );
}
