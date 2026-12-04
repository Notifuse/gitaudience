import type { Executor } from '@gitaudience/db';
import { readFixtureMarker } from '@gitaudience/db/fixtures/read';
import { type ApiEnv, DomainError } from '@gitaudience/shared';
import {
  Inject,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestMiddleware,
  type NestModule,
  Optional,
  RequestMethod,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { DB, DEMO_MODE, ENV } from '../tokens.js';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Whether a request under /api/* passes the Origin check (model §5, fiche 10,
 * T04.18): POST, PUT, PATCH and DELETE must carry the exact origin of
 * PUBLIC_URL, the only origin of the console. Other methods, and /mcp (Bearer
 * token, no cookie), are not concerned.
 */
export function originAllowed(method: string, origin: string | undefined, publicOrigin: string): boolean {
  if (!WRITE_METHODS.has(method.toUpperCase())) return true;
  return origin === publicOrigin;
}

function requestPathname(request: Request): string {
  const raw = request.originalUrl || request.url || request.path;
  return raw.split('?')[0] ?? raw;
}

function isPathOrSubpath(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

@Injectable()
export class OriginMiddleware implements NestMiddleware {
  private readonly publicOrigin: string;

  constructor(
    @Inject(ENV) env: Pick<ApiEnv, 'PUBLIC_URL'>,
    @Optional() @Inject(DB) private readonly db?: Executor,
    @Optional() @Inject(DEMO_MODE) private readonly demoMode = false,
  ) {
    this.publicOrigin = new URL(env.PUBLIC_URL).origin;
  }

  async use(request: Request, _response: Response, next: NextFunction): Promise<void> {
    const pathname = requestPathname(request);

    if (!this.demoMode) {
      if (
        !isPathOrSubpath(pathname, '/mcp') &&
        !originAllowed(request.method, request.headers.origin, this.publicOrigin)
      ) {
        throw new DomainError('forbidden_origin');
      }
      next();
      return;
    }

    // Demo mode (fiche 10, fiche 23): check readiness first (503 demo_preparing),
    // then refuse /mcp, all /api/auth/* login/session routes, and non-GET/HEAD writes (403 demo_read_only).
    if (this.db !== undefined) {
      const fixture = await readFixtureMarker(this.db);
      if (fixture?.scenario !== 'demo') {
        throw new DomainError('demo_preparing');
      }
    }
    if (isPathOrSubpath(pathname, '/mcp') || isPathOrSubpath(pathname, '/api/auth')) {
      throw new DomainError('demo_read_only');
    }
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      throw new DomainError('demo_read_only');
    }
    next();
  }
}

/**
 * Loaded by the api only:
 * - outside demo mode, runs the Origin check before routing for every `/api/*` path;
 * - in demo mode, enforces `demo_preparing` and `demo_read_only` before routing on `/api/*` and `/mcp*`.
 */
@Module({})
export class OriginModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(OriginMiddleware)
      .forRoutes(
        { path: 'api/{*path}', method: RequestMethod.ALL },
        { path: 'mcp', method: RequestMethod.ALL },
        { path: 'mcp/{*path}', method: RequestMethod.ALL },
      );
  }
}
