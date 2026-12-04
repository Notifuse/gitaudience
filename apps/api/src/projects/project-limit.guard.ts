import { DomainError } from '@gitaudience/shared';
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ALLOW_WHEN_LIMIT_BLOCKED } from '../infra/projects/allow-when-limit-blocked.js';
import { currentProjectOrNull } from '../infra/projects/project-context.js';
import { EntitlementService } from './entitlement.service.js';

/**
 * Global guard running immediately after `ProjectScopeGuard` on every
 * `/api/projects/:slug/*` request (model §2.1, fiche 25): refuses requests
 * with `403 project_limit_exceeded` when `blockedByLimit = true` (`state ∈
 * {'free', 'unknown'}` and `used > 500`), unless the handler carries
 * `@AllowWhenLimitBlocked()`.
 */
@Injectable()
export class ProjectLimitGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(EntitlementService) private readonly entitlement: EntitlementService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const request = context.switchToHttp().getRequest<Request>();
    const project = currentProjectOrNull(request);
    if (project === null) return true;

    const allowed = this.reflector.getAllAndOverride<boolean>(ALLOW_WHEN_LIMIT_BLOCKED, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (allowed === true) return true;

    if (await this.entitlement.isBlocked(project.id)) {
      throw new DomainError('project_limit_exceeded');
    }
    return true;
  }
}
