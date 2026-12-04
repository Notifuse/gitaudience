import type { PeopleFilter, PersonListView } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { ConfigProvider, Drawer } from 'antd';
import { useEffect, useState } from 'react';
import { LinkButton } from '../../components/LinkButton.js';
import { canonicalFilterKey, listQuery } from '../../people/list.js';
import { useProject } from '../../projects/context.js';
import {
  compareReposQuery,
  compareReposQueryKey,
  configQuery,
  peopleQuery,
  projectQueryKey,
} from '../../projects/queries.js';
import { StargazersTable } from '../people/StargazersTable.js';
import { muted, small, useShown } from '../people/ui.js';

export interface StargazersSlice {
  /** Raw title (passed through `useShown()` inside the drawer for E21). */
  title: string;
  /** Optional subtitle (e.g. intersection label, also passed through `useShown()`). */
  subtitle?: string;
  /** Exact `PeopleFilter` shared between the preview query and « Open in Stargazers ». */
  filter: PeopleFilter;
}

const NO_MOTION = { motionAppear: false, motionEnter: false, motionLeave: false } as const;
const NO_MOTION_THEME = { token: { motion: false } } as const;

/** Clamps `page` back to `data.pages` when a higher page became empty (keeps `1` when empty). */
export function clampDrawerPage(page: number, data: PersonListView | undefined): number {
  if (data === undefined || data.items.length > 0 || data.total === 0 || data.pages === 0) return page;
  return Math.min(page, data.pages);
}

/** Invalidates Overlap dependencies after a `400 validation` stale slice error. */
export async function refreshOverlapAfterStaleSlice(queryClient: QueryClient, slug: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: configQuery(slug).queryKey }),
    queryClient.invalidateQueries({ queryKey: compareReposQueryKey(slug) }),
    queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'reports'] }),
  ]);
}

/**
 * Motion-off Stargazers preview drawer for Overlap (fiche 18, `identite-graphique.md` §4.10, #130).
 * The `<Drawer>` shell stays mounted at all times so antd's `focusTriggerAfterClose` restores
 * keyboard focus natively to the triggering bar button upon Escape, close icon, or mask click.
 * The inner body mounts only while `open` (zero `/people` or `/enrichment` calls while closed)
 * and is keyed by canonical filter JSON so `keepPreviousData` paginates smoothly within one
 * slice without flashing rows across different slices.
 */
export function StargazersDrawer({ slice, onClose }: { slice: StargazersSlice | null; onClose: () => void }) {
  const { slug, project, isDemo } = useProject();
  const { t } = useLingui();
  const shown = useShown();
  const open = slice !== null && !project.limit.blockedByLimit;

  useEffect(() => {
    if (slice !== null && project.limit.blockedByLimit) onClose();
  }, [slice, project.limit.blockedByLimit, onClose]);

  const sliceKey = slice === null ? '' : canonicalFilterKey(slice.filter);

  return (
    <ConfigProvider theme={NO_MOTION_THEME}>
      <Drawer
        open={open}
        onClose={onClose}
        destroyOnHidden
        size="min(1160px, 92vw)"
        closable={{ 'aria-label': t`Close` }}
        motion={NO_MOTION}
        maskMotion={NO_MOTION}
        title={
          slice === null ? null : (
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate text-title font-semibold text-base-content">{shown(slice.title)}</span>
              {slice.subtitle === undefined ? null : (
                <span className={`${small} font-normal ${muted}`}>{shown(slice.subtitle)}</span>
              )}
            </div>
          )
        }
        extra={
          slice === null ? null : (
            <LinkButton size="small" to="/p/$slug/stargazers" params={{ slug }} search={{ filter: slice.filter }}>
              <Trans>Open in Stargazers</Trans>
            </LinkButton>
          )
        }
      >
        {open && slice !== null ? (
          <StargazersDrawerBody
            key={sliceKey}
            slug={slug}
            appConnected={project.githubAppConnected}
            isDemo={isDemo}
            filter={slice.filter}
            onClose={onClose}
          />
        ) : null}
      </Drawer>
    </ConfigProvider>
  );
}

function StargazersDrawerBody({
  slug,
  appConnected,
  isDemo,
  filter,
  onClose,
}: {
  slug: string;
  appConnected: boolean;
  isDemo: boolean;
  filter: PeopleFilter;
  onClose: () => void;
}) {
  const [page, setPage] = useState(1);
  const queryClient = useQueryClient();
  // Fixed `first_star` sort (no `sort` param, zero `/enrichment` call).
  const query = listQuery({ filter, page });
  const list = useQuery(peopleQuery(slug, query));
  const config = useQuery(configQuery(slug));
  const repos = useQuery(compareReposQuery(slug, appConnected));

  useEffect(() => {
    const next = clampDrawerPage(page, list.data);
    if (next !== page) setPage(next);
  }, [list.data, page]);

  const onCloseAndRefresh = () => {
    onClose();
    void refreshOverlapAfterStaleSlice(queryClient, slug);
  };

  return (
    <StargazersTable
      mode="preview"
      slug={slug}
      isDemo={isDemo}
      data={list.data}
      isError={list.isError}
      error={list.error}
      onRetry={() => void list.refetch()}
      page={page}
      onPage={setPage}
      filter={filter}
      config={config.data}
      compared={repos.data?.items ?? []}
      onCloseAndRefresh={onCloseAndRefresh}
    />
  );
}
