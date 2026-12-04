import type { ConfigStateView, HighlightedReport, ProjectView } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button, Checkbox } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { choiceCard, choiceCardSelected } from '../../components/ui.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import { ReportsSync } from '../../onboarding/reportsSync.js';
import { highlightedChoices, toggleHighlighted } from '../../onboarding/sync.js';
import { Banner, box, h1, muted, small } from './ui.js';

/**
 * Step 8 of project onboarding (fiche 21, #111, #112):
 * Choose the reports pinned to the project dashboard, saved via `ReportsSync`
 * to `PUT /api/projects/:slug/highlighted-reports`, then complete onboarding
 * (`step = 9`) and open `/p/:slug/`.
 */
export function HighlightedReportsStep({
  project,
  config,
  onProjectUpdated,
  onPrevious,
  onFinish,
  finishing,
}: {
  project: ProjectView;
  config: ConfigStateView;
  onProjectUpdated: (next: ProjectView) => void;
  onPrevious?: () => void;
  onFinish: () => Promise<void>;
  finishing: boolean;
}) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);

  const facts = config.published?.config.facts ?? [];
  const choices = useMemo(() => highlightedChoices(facts), [facts]);
  const order = useMemo(() => choices.map((choice) => choice.key), [choices]);
  const offered = useMemo(() => new Set<string>(order), [order]);
  const [selected, setSelected] = useState<HighlightedReport[]>(() =>
    (project.highlightedReports ?? []).filter((key): key is HighlightedReport => offered.has(key)),
  );
  const [saveError, setSaveError] = useState<unknown>(null);

  const syncRef = useRef<ReportsSync<ProjectView> | null>(null);
  if (syncRef.current === null) {
    syncRef.current = new ReportsSync<ProjectView>({
      save: (reports) => api.changeHighlightedReports(project.slug, reports),
      onSaved: (view) => onProjectUpdated(view),
      onError: setSaveError,
    });
  }

  useEffect(() => {
    setSelected((project.highlightedReports ?? []).filter((key): key is HighlightedReport => offered.has(key)));
  }, [project.highlightedReports, offered]);

  const labelOf = (choice: (typeof choices)[number]): string => {
    if (choice.fact !== undefined) return choice.fact;
    switch (choice.key) {
      case 'overlap':
        return t`Overlap with compared repos`;
      case 'companies':
        return t`Top companies`;
      default:
        return choice.key;
    }
  };

  const toggle = (key: HighlightedReport) => {
    const next = toggleHighlighted(order, selected, key);
    setSelected(next);
    syncRef.current?.write(next);
  };

  const handlePrevious = async () => {
    if (onPrevious === undefined) return;
    try {
      await syncRef.current?.flush();
      onPrevious();
    } catch {
      // Error displayed in banner.
    }
  };

  const handleFinish = async () => {
    try {
      await syncRef.current?.flush();
      await onFinish();
    } catch {
      // Error displayed in banner.
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h1 className={h1}>
          <Trans>Highlighted reports</Trans>
        </h1>
        <span className={muted}>
          <Trans>
            Choose which cards appear on your project dashboard. You can change them later from the dashboard.
          </Trans>
        </span>
      </div>

      {saveError !== null && saveError !== undefined ? (
        <Banner kind="warn">
          <span className={small}>
            {errorMessage(saveError, locale) ?? t`Could not save your selection. Try again.`}
          </span>
        </Banner>
      ) : null}

      <section className={`${box} gap-4`}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {choices.map((choice) => {
            const checked = selected.includes(choice.key);
            const controlId = `highlighted-report-${choice.key}`;
            return (
              <label
                key={choice.key}
                htmlFor={controlId}
                className={`flex cursor-pointer items-center gap-2.5 px-3.5 py-2.5 transition-colors ${
                  checked ? choiceCardSelected : choiceCard
                }`}
              >
                <Checkbox id={controlId} checked={checked} onChange={() => toggle(choice.key)} />
                <span className={`font-semibold ${checked ? 'text-primary-text' : 'text-base-content'}`}>
                  {labelOf(choice)}
                </span>
              </label>
            );
          })}
        </div>
      </section>

      <div className="flex items-center justify-between gap-2 pt-1">
        {onPrevious === undefined ? (
          <span />
        ) : (
          <Button onClick={() => void handlePrevious()}>
            <Trans>Previous</Trans>
          </Button>
        )}
        <Button type="primary" loading={finishing} onClick={() => void handleFinish()}>
          <Trans>Open the dashboard</Trans>
        </Button>
      </div>
    </div>
  );
}
