import { demoRobotsTxt } from '@gitaudience/shared';
import { Controller, Get, Header, Inject, Module, Res } from '@nestjs/common';
import type { Response } from 'express';
import { RouteAction } from '../infra/auth/route-action.js';
import { DEMO_MODE } from '../infra/tokens.js';

/** Outside demo mode, an instance has nothing to have indexed (fiche 00, #80). */
export const ROBOTS_TXT = 'User-agent: *\nDisallow: /\n';

/**
 * `GET /robots.txt` (fiche 00, fiche 23): served by the api, never `index.html`.
 * In demo mode, built from the single shared indexable path rules on `/p/n8n`
 * (RFC 9309 safe, never `Allow: /p/*`), with `X-Robots-Tag` removed (T23.21).
 */
@Controller('robots.txt')
export class RobotsController {
  constructor(@Inject(DEMO_MODE) private readonly demoMode: boolean) {}

  @Get()
  @RouteAction('public', 'read')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  get(@Res({ passthrough: true }) response: Response): string {
    if (this.demoMode) {
      response.removeHeader('X-Robots-Tag');
      return demoRobotsTxt();
    }
    return ROBOTS_TXT;
  }
}

/** Loaded by the api only. */
@Module({ controllers: [RobotsController] })
export class RobotsModule {}
