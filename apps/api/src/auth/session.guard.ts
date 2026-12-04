import type { Executor } from '@gitaudience/db';
import type { MemberRow } from '@gitaudience/db/auth/read';
import { touchSession } from '@gitaudience/db/auth/write';
import { authRules, DomainError, type MemberRole, memberRoles, roleAllows } from '@gitaudience/shared';
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { ROUTE_ACTION, type RouteDeclaration } from '../infra/auth/route-action.js';
import type { Clock } from '../infra/clock/clock.js';
import { CLOCK, DB, DEMO_MODE } from '../infra/tokens.js';
import { LoginSecrets } from './secrets.js';
import { readSessionCookie, setSessionCookie } from './session-cookie.js';

/** The member of a request, set by the guard for every route other than `public`. */
const members = new WeakMap<Request, MemberRow>();

export function currentMember(request: Request): MemberRow {
  const member = members.get(request);
  if (member === undefined) throw new Error('currentMember: the route is public or the guard did not run');
  return member;
}

/** The token of the session cookie of a request (logout). */
export function sessionToken(request: Request): string | null {
  return readSessionCookie(request.headers.cookie);
}

function isRole(value: string): value is MemberRole {
  return (memberRoles as readonly string[]).includes(value);
}

/**
 * Session guard and role guard of every route (fiche 10, model §2.1), after
 * the Origin check (middleware): a `public` route passes; any other needs a
 * valid session (cookie absent, session unknown or expired:
 * `unauthenticated`, the same body whatever the reason), extended at each
 * use; then the role, read again in the database at each request, must
 * allow the declared action (`forbidden_role`).
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(DB) private readonly db: Executor,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LoginSecrets) private readonly secrets: LoginSecrets,
    @Inject(DEMO_MODE) private readonly demoMode: boolean,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const declared = this.reflector.getAllAndOverride<RouteDeclaration | undefined>(ROUTE_ACTION, [
      context.getHandler(),
      context.getClass(),
    ]);
    // Checked at start-up (RouteDeclarations): a route without a declaration never runs.
    if (declared === undefined) throw new Error('route without a declared action');

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();

    if (this.demoMode) {
      const method = request.method.toUpperCase();
      if ((method !== 'GET' && method !== 'HEAD') || declared.nature === 'write') {
        throw new DomainError('demo_read_only');
      }
      if (declared.action === 'public') return true;
      const now = this.clock.now();
      members.set(request, {
        id: 0,
        email: 'demo@example.com',
        role: 'owner',
        status: 'active',
        isRoot: true,
        locale: 'en',
        createdAt: now,
        lastLoginAt: now,
      });
      return true;
    }

    if (declared.action === 'public') return true;

    const token = readSessionCookie(request.headers.cookie);
    if (token === null) throw new DomainError('unauthenticated');
    const now = this.clock.now();
    const member = await touchSession(
      this.db,
      this.secrets.tokenHash(token),
      now,
      new Date(now.getTime() + authRules.sessionTtlMs),
    );
    if (member === null || !isRole(member.role)) throw new DomainError('unauthenticated');
    setSessionCookie(http.getResponse<Response>(), token);
    members.set(request, member);
    if (!roleAllows(member.role, declared.action)) throw new DomainError('forbidden_role');
    return true;
  }
}
