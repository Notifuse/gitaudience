import type { ProjectWithRepo } from '@gitaudience/db/projects/read';
import type { Request } from 'express';

const projectByRequest = new WeakMap<Request, ProjectWithRepo>();

/** Stores the project resolved by `ProjectScopeGuard` for this HTTP request. */
export function attachProject(request: Request, project: ProjectWithRepo): void {
  projectByRequest.set(request, project);
}

/** The resolved project attached by `ProjectScopeGuard` on `/api/projects/:slug/*` routes. */
export function currentProject(request: Request): ProjectWithRepo {
  const project = projectByRequest.get(request);
  if (project === undefined) throw new Error('ProjectScopeGuard did not run on this route');
  return project;
}

/** The resolved project attached by `ProjectScopeGuard`, or null on non-project routes. */
export function currentProjectOrNull(request: Request): ProjectWithRepo | null {
  return projectByRequest.get(request) ?? null;
}
