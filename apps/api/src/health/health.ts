import type { Executor } from '@gitaudience/db';
import { pingDatabase } from '@gitaudience/db/health/read';
import { Controller, Get, Inject, Module, Res } from '@nestjs/common';
import type { Response } from 'express';
import { RouteAction } from '../infra/auth/route-action.js';
import { DB } from '../infra/tokens.js';

/** The database must answer `SELECT 1` within this delay (fiche 00). */
export const HEALTH_TIMEOUT_MS = 2000;

export type Health = { status: 'ok' } | { status: 'unavailable' };

/** Ok when `ping` resolves within the delay; otherwise unavailable, without any detail of the error. */
export async function checkHealth(ping: () => Promise<void>, timeoutMs = HEALTH_TIMEOUT_MS): Promise<Health> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const answered = ping().then(
    () => true,
    () => false,
  );
  try {
    return (await Promise.race([answered, timeout])) ? { status: 'ok' } : { status: 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `GET /health` (fiche 00): no session, no version, no configuration. Used by
 * the healthcheck of the api in the reference compose and by the e2e test.
 * The worker has no health route.
 */
@Controller('health')
export class HealthController {
  constructor(@Inject(DB) private readonly db: Executor) {}

  @Get()
  @RouteAction('public', 'read')
  async get(@Res({ passthrough: true }) response: Response): Promise<Health> {
    const health = await checkHealth(() => pingDatabase(this.db));
    if (health.status !== 'ok') response.status(503);
    return health;
  }
}

/** Loaded by the api only. */
@Module({ controllers: [HealthController] })
export class HealthModule {}
