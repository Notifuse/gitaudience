import type { ProjectSummaryView, ProjectView, SettingsAboutView } from '@gitaudience/shared';
import { createContext, useContext } from 'react';

export interface ActiveProjectState {
  slug: string;
  project: ProjectView;
  projects: readonly ProjectSummaryView[];
  about: SettingsAboutView | undefined;
  isDemo: boolean;
}

export const ProjectContext = createContext<ActiveProjectState | null>(null);

/** Active project inside `/p/:slug/*` routes. Throws if used outside a project route. */
export function useProject(): ActiveProjectState {
  const value = useContext(ProjectContext);
  if (value === null) throw new Error('useProject() must be called inside a /p/:slug route');
  return value;
}

/** Optional active project (returns null on `/settings/*` routes). */
export function useOptionalProject(): ActiveProjectState | null {
  return useContext(ProjectContext);
}
