import type { Executor } from '@gitaudience/db';
import { readProjectBySlug } from '@gitaudience/db/projects/read';
import { DomainError, PROJECT_ONBOARDING_DONE, projectSlugSchema } from '@gitaudience/shared';
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { currentMember } from '../auth/session.guard.js';
import { attachProject } from '../infra/projects/project-context.js';
import { DB } from '../infra/tokens.js';

/**
 * Resolves `:slug` on `/api/projects/:slug/*` routes (model §2.1, fiche 24):
 * runs after `SessionGuard` (which enforces auth and role). Rejects an unknown
 * or malformed slug, or an unfinished project (`onboarding_step < 9`) accessed
 * by a `member`, with `404 not_found`.
 */
@Injectable()
export class ProjectScopeGuard implements CanActivate {
  constructor(@Inject(DB) private readonly db: Executor) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const request = context.switchToHttp().getRequest<Request>();
    const rawSlug = request.params?.slug;
    if (typeof rawSlug !== 'string' || !request.path.startsWith('/api/projects/')) return true;
    const parsed = projectSlugSchema.safeParse(rawSlug);
    if (!parsed.success) throw new DomainError('not_found');
    const project = await readProjectBySlug(this.db, parsed.data);
    if (project === null) throw new DomainError('not_found');
    const member = currentMember(request);
    if (project.onboardingStep < PROJECT_ONBOARDING_DONE && member.role === 'member') {
      throw new DomainError('not_found');
    }
    attachProject(request, project);
    return true;
  }
}
