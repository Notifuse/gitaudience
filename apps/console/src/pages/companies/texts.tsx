import type { CompanyFactValue, CompareRepoView, ValueLabel } from '@gitaudience/shared';
import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { shortRepo } from '../../companies/search.js';
import { useProject } from '../../projects/context.js';
import { compareReposQuery } from '../../projects/queries.js';
import { palette } from '../../theme/palette.js';
import { useShown } from '../people/ui.js';

/** Couleurs pastel des pastilles des repos de comparaison (§2.6). */
const repoColors = [palette.info, palette.accent, palette.secondary, palette.primary, palette.warning, palette.success];

export function useCompanyTexts() {
  const { t } = useLingui();
  const shown = useShown();
  const option = (value: ValueLabel): string =>
    value.removed ? t`${shown(value.label)} (removed)` : shown(value.label);
  const fact = (value: CompanyFactValue | null, counts = false): string => {
    if (value === null) return t`Unknown`;
    switch (value.type) {
      case 'choice':
        return option(value.value);
      case 'bool':
        return value.value ? t`Yes` : t`No`;
      case 'text':
        return shown(value.value);
      case 'multi':
        return value.values
          .map((entry) => (counts ? `${option(entry.value)} (${entry.count})` : option(entry.value)))
          .join(counts ? ' · ' : ', ');
      case 'list':
        return value.values
          .map((entry) => (counts ? `${shown(entry.value)} (${entry.count})` : shown(entry.value)))
          .join(counts ? ' · ' : ', ');
    }
  };
  return { option, fact, shown, unknown: t`Unknown` };
}

/** Comparison repositories of the active project: short name and dot color by id. */
export function useCompareRepos(): {
  list: CompareRepoView[];
  name: (id: number) => string;
  color: (id: number) => string;
} {
  const { slug, project } = useProject();
  const repos = useQuery(compareReposQuery(slug, project.githubAppConnected));
  const list = repos.data?.items ?? [];
  const rank = new Map(list.map((repo, index) => [repo.id, index]));
  return {
    list,
    name: (id) => {
      const repo = list.find((candidate) => candidate.id === id);
      return repo === undefined ? '' : shortRepo(repo.fullName);
    },
    color: (id) => repoColors[(rank.get(id) ?? 0) % repoColors.length] ?? palette.info,
  };
}
