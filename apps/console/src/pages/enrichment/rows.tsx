import type { ConfigStateView, EnrichmentScreenRow } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { Pagination } from 'antd';
import { type ReactNode, useState } from 'react';
import { profileScore, roleValues } from '../../enrichment/screen.js';
import { useProject } from '../../projects/context.js';
import { LevelTag, muted, table, tagGold, td, th, useShown } from '../people/ui.js';

export interface Columns {
  roles: boolean;
  profile: { id: number; name: string } | null;
}

export function columnsOf(config: ConfigStateView): Columns {
  const roles = (config.published?.config.facts ?? []).some(
    (fact) => fact.key === 'roles' && fact.type === 'multi' && fact.scope === 'person',
  );
  const first = config.profiles
    .filter((profile) => profile.archivedAt === null)
    .sort((a, b) => a.displayOrder - b.displayOrder)[0];
  return { roles, profile: first === undefined ? null : { id: first.id, name: first.name } };
}

const dash = <span className={muted}>—</span>;

export function Head({ columns, before, after }: { columns: Columns; before?: ReactNode; after?: ReactNode }) {
  const { t } = useLingui();
  const shown = useShown();
  const profile = columns.profile === null ? '' : shown(columns.profile.name);
  return (
    <thead>
      <tr>
        <th className={th}>
          <Trans>Person</Trans>
        </th>
        {before}
        {columns.roles ? (
          <th className={th}>
            <Trans>Roles</Trans>
          </th>
        ) : null}
        {columns.profile === null ? null : <th className={th}>{t`Score: ${profile}`}</th>}
        <th className={th}>
          <Trans>Confidence</Trans>
        </th>
        <th className={`${th} text-right`}>
          <Trans>Sources</Trans>
        </th>
        {after}
      </tr>
    </thead>
  );
}

export function ValueCells({
  row,
  columns,
  config,
}: {
  row: EnrichmentScreenRow;
  columns: Columns;
  config: ConfigStateView;
}) {
  return (
    <>
      {columns.roles ? (
        <td className={td}>
          <Roles row={row} config={config} />
        </td>
      ) : null}
      {columns.profile === null ? null : (
        <td className={td}>
          <Score score={profileScore(row, columns.profile)} />
        </td>
      )}
      <td className={td}>
        <Confidence value={row.confidence} />
      </td>
      <td className={`${td} text-right tabular-nums`}>{row.sources === null ? dash : row.sources}</td>
    </>
  );
}

function Score({ score }: { score: ReturnType<typeof profileScore> }) {
  if (score === null || score.level === null) return dash;
  return (
    <span className="inline-flex items-center gap-1.5">
      <LevelTag level={score.level} />
      {score.stale ? (
        <span className={tagGold}>
          <Trans>to recompute</Trans>
        </span>
      ) : null}
    </span>
  );
}

function Roles({ row, config }: { row: EnrichmentScreenRow; config: ConfigStateView }) {
  const { t } = useLingui();
  const shown = useShown();
  const roles = roleValues(row.roles);
  switch (roles.kind) {
    case 'none':
      return dash;
    case 'unknown':
      return (
        <span className={muted}>
          <Trans>Unknown</Trans>
        </span>
      );
    case 'not_searched':
      return (
        <span className={muted}>
          <Trans>Not searched</Trans>
        </span>
      );
    case 'values': {
      const options = config.published?.config.facts.find((fact) => fact.key === 'roles')?.options ?? [];
      const labels = roles.keys.map((key) => {
        const published = options.find((option) => option.key === key);
        if (published !== undefined) return shown(published.label);
        const removed = config.removedOptions.find((option) => option.factKey === 'roles' && option.key === key);
        return t`${shown(removed?.label ?? key)} (removed)`;
      });
      return <span>{labels.join(', ')}</span>;
    }
  }
}

function Confidence({ value }: { value: EnrichmentScreenRow['confidence'] }) {
  const { t } = useLingui();
  if (value === null) return dash;
  const labels = {
    high: t({ message: 'high', context: 'confidence' }),
    medium: t({ message: 'medium', context: 'confidence' }),
    low: t({ message: 'low', context: 'confidence' }),
  };
  return <span>{labels[value]}</span>;
}

export function PersonLink({ row }: { row: Pick<EnrichmentScreenRow, 'personId' | 'login'> }) {
  const { slug, isDemo } = useProject();
  const { t } = useLingui();
  return (
    <Link
      to="/p/$slug/people/$personId"
      params={{ slug, personId: String(row.personId) }}
      className="text-primary-text"
    >
      {isDemo ? t`Person #${String(row.personId)}` : `@${row.login}`}
    </Link>
  );
}

export { table, td, th };

/** Rows shown per page in the tables of the Enrichment screen (calibration, latest enrichments). */
export const TABLE_PAGE_SIZE = 10;

/** The current page of `rows` (10 per page); the page is brought back in range when the rows shrink. */
export function usePagedRows<T>(rows: readonly T[]) {
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(rows.length / TABLE_PAGE_SIZE));
  const current = Math.min(page, pages);
  const start = (current - 1) * TABLE_PAGE_SIZE;
  return { page: current, setPage, shown: rows.slice(start, start + TABLE_PAGE_SIZE), total: rows.length };
}

/** Small pagination under a table, only when there is more than one page. */
export function TablePager({
  page,
  total,
  onChange,
}: {
  page: number;
  total: number;
  onChange: (page: number) => void;
}) {
  if (total <= TABLE_PAGE_SIZE) return null;
  return (
    <div className="flex justify-end">
      <Pagination
        size="small"
        current={page}
        pageSize={TABLE_PAGE_SIZE}
        total={total}
        showSizeChanger={false}
        onChange={onChange}
      />
    </div>
  );
}
