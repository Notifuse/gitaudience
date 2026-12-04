import type { SettingsAboutView } from '@gitaudience/shared';
import { Controller, Get, Inject, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { currentMember } from '../auth/session.guard.js';
import { RouteAction } from '../infra/auth/route-action.js';
import { InstanceService } from './instance.service.js';

/** Instance version view read by the console (fiche 22, #131, #153). */
@Controller('api/settings')
export class InstanceController {
  constructor(@Inject(InstanceService) private readonly instance: InstanceService) {}

  @Get('about')
  @RouteAction('read', 'read')
  async about(@Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<SettingsAboutView> {
    // Varies by member role (`checkForUpdates` is true for owners only, #153): never cache in a shared proxy.
    response.setHeader('Cache-Control', 'private, no-store');
    const role = currentMember(request).role === 'owner' ? 'owner' : 'member';
    return this.instance.about(role);
  }
}
