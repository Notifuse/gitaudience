import { CaretDownOutlined, CaretUpOutlined } from '@ant-design/icons';
import type { CohortsView } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { cohortRows, quarterOf } from '../../reports/repo.js';
import { palette } from '../../theme/palette.js';
import { table, td, th } from '../people/ui.js';
import { Empty, muted, ReportCard, useFactConfig, useNumbers } from './ui.js';

/**
 * Couleurs des repos et carte `Cohorts` du tableau de bord conservées après
 * le retrait de `/p/:slug/repos` (#128) et du portrait sur Overlap (#149).
 */
export const OWN_REPO_COLOR = palette.primary;
export const COMPARE_REPO_COLOR = palette.info;

export function Cohorts({
  view,
  filtered = false,
}: {
  view: { cohorts: CohortsView; computedAt: string };
  filtered?: boolean;
}) {
  const { t } = useLingui();
  const { n, pct } = useNumbers();
  const config = useFactConfig();
  const rows = cohortRows(view.cohorts);
  const now = new Date(view.computedAt);
  const allEmpty = view.cohorts.quarters.every((quarter) => quarter.enriched === 0);
  return (
    <ReportCard
      label={t`Cohorts: who arrives, quarter by quarter`}
      title={<Trans>Cohorts: who arrives, quarter by quarter</Trans>}
      subtitle={
        <Trans>
          Roles of new stargazers by the date of their star · base: the enriched people of each quarter (row “Enriched
          people”) · a person can have several values, shares can exceed 100%
        </Trans>
      }
    >
      {filtered && allEmpty ? (
        <Empty>
          <span>
            <Trans>No enriched person matches these filters.</Trans>
          </span>
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className={`${table} min-w-[720px]`}>
            <thead>
              <tr>
                <th className={th}>{config.factLabel('roles')}</th>
                {view.cohorts.quarters.map((quarter) => {
                  const { number, year, current } = quarterOf(quarter.start, now);
                  return (
                    <th key={quarter.start} className={`${th} text-right`}>
                      {current ? (
                        <Trans>
                          Q{number} {year} (in progress)
                        </Trans>
                      ) : (
                        <Trans>
                          Q{number} {year}
                        </Trans>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key ?? 'others'}>
                  <td className={td}>
                    {row.key === null ? t({ message: `Others` }) : (config.optionLabel('roles', row.key) ?? row.key)}
                  </td>
                  {row.shares.map((share, index) => {
                    const prev = index > 0 ? (row.shares[index - 1] ?? null) : null;
                    const delta =
                      share !== null && prev !== null ? Math.round(share * 100) - Math.round(prev * 100) : null;
                    return (
                      <td
                        key={view.cohorts.quarters[index]?.start ?? index}
                        className={`${td} text-right tabular-nums`}
                      >
                        <span className="inline-flex items-center justify-end gap-1.5">
                          <span>{share === null ? '—' : pct(share * 1000, 1000)}</span>
                          {index === 0 ? null : delta !== null && delta !== 0 ? (
                            <span
                              className={`inline-flex h-5 w-14 items-center justify-center gap-0.5 whitespace-nowrap rounded-selector px-1.5 text-caption font-medium tabular-nums ${
                                delta > 0
                                  ? 'bg-success-light text-success-content'
                                  : 'bg-warning-light text-warning-content'
                              }`}
                            >
                              {delta > 0 ? (
                                <CaretUpOutlined aria-hidden="true" />
                              ) : (
                                <CaretDownOutlined aria-hidden="true" />
                              )}
                              <span>{`${delta > 0 ? '+' : ''}${delta} %`}</span>
                            </span>
                          ) : (
                            <span aria-hidden="true" className="inline-block w-14" />
                          )}
                        </span>
                      </td>
                    );
                  })}
                </tr>
              ))}
              <tr>
                <td className={`${td} ${muted}`}>
                  <Trans>Enriched people</Trans>
                </td>
                {view.cohorts.quarters.map((quarter, index) => (
                  <td key={quarter.start} className={`${td} ${muted} text-right tabular-nums`}>
                    <span className="inline-flex items-center justify-end gap-1.5">
                      <span>{n(quarter.enriched)}</span>
                      {index === 0 ? null : <span aria-hidden="true" className="inline-block w-14" />}
                    </span>
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </ReportCard>
  );
}
