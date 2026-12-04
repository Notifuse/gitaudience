import {
  type CompareRepoListView,
  type CompareRepoView,
  compareRepoAddInputSchema,
  DomainError,
  type GithubAppsListView,
  githubAppManifestInputSchema,
  githubRules,
  INSTALLATION_RETURN_COOKIE,
  installationReturnInputSchema,
  type ManifestFormView,
} from '@gitaudience/shared';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseFilters,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { currentMember } from '../auth/session.guard.js';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { currentProject } from '../infra/projects/project-context.js';
import { GithubService } from './github.service.js';
import {
  DEFAULT_GITHUB_RETURN_PATH,
  readInstallationReturnCookie,
  SettingsRedirectFilter,
  setCallbackReturnTarget,
} from './settings-redirect.filter.js';

const callbackQuerySchema = z.object({
  code: z.string().min(1).max(200),
  state: z.string().min(1).max(1000),
});

const idSchema = z.coerce.number().int().positive().max(2_147_483_647);

/**
 * Multi-App GitHub routes (fiche 11), per-project comparison repositories
 * (fiche 13 & 22), and per-project manual stargazer sync (`POST
 * /api/projects/:slug/sync`).
 */
@Controller('api')
export class GithubController {
  constructor(@Inject(GithubService) private readonly github: GithubService) {}

  @Get('github/apps')
  @RouteAction('read', 'read')
  async apps(@Req() request: Request): Promise<GithubAppsListView> {
    return this.github.apps(currentMember(request).role === 'owner' ? 'owner' : 'member');
  }

  /** Enqueues a manual installation cache refresh for the worker (fiche 11, T11.14). */
  @Post('github/apps/refresh')
  @RouteAction('administer', 'write')
  @HttpCode(202)
  async refreshApps(): Promise<void> {
    await this.github.refreshInstallations();
  }

  @Post('github/apps/manifest')
  @RouteAction('administer', 'write')
  @HttpCode(200)
  async manifest(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ManifestFormView> {
    const input = parseInput(githubAppManifestInputSchema, body);
    const form = await this.github.manifestForm(currentMember(request), input);
    response.cookie(INSTALLATION_RETURN_COOKIE, input.return_to, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.github.isSecurePublicUrl(),
      path: '/api/github/installation/callback',
      maxAge: githubRules.installationReturnCookieTtlSeconds * 1000,
    });
    return form;
  }

  /** Sets the short return cookie before the console leaves for GitHub (install, add or remove repos). */
  @Post('github/installation/return')
  @RouteAction('administer', 'write')
  @HttpCode(204)
  installationReturn(@Body() body: unknown, @Res({ passthrough: true }) response: Response): void {
    const input = parseInput(installationReturnInputSchema, body);
    response.cookie(INSTALLATION_RETURN_COOKIE, input.return_to, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.github.isSecurePublicUrl(),
      path: '/api/github/installation/callback',
      maxAge: githubRules.installationReturnCookieTtlSeconds * 1000,
    });
  }

  @Delete('github/apps/:id')
  @RouteAction('administer', 'write')
  @HttpCode(204)
  async disconnect(@Param('id') id: string): Promise<void> {
    await this.github.disconnectApp(parseInput(idSchema, id));
  }

  @Get('github/manifest/callback')
  @RouteAction('administer', 'write')
  @UseFilters(SettingsRedirectFilter)
  async manifestCallback(@Req() request: Request, @Query() query: unknown, @Res() response: Response): Promise<void> {
    const parsed = callbackQuerySchema.safeParse(query);
    if (!parsed.success) throw new DomainError('validation');
    const verified = this.github.verifyManifestState(currentMember(request), parsed.data.state);
    setCallbackReturnTarget(request, verified.returnTo);
    await this.github.manifestCallback(verified, parsed.data.code);
    response.redirect(303, verified.returnTo);
  }

  @Get('github/installation/callback')
  @RouteAction('administer', 'write')
  @UseFilters(SettingsRedirectFilter)
  async installationCallback(@Req() request: Request, @Res() response: Response): Promise<void> {
    const returnTo = readInstallationReturnCookie(request) ?? DEFAULT_GITHUB_RETURN_PATH;
    setCallbackReturnTarget(request, returnTo);
    response.clearCookie(INSTALLATION_RETURN_COOKIE, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.github.isSecurePublicUrl(),
      path: '/api/github/installation/callback',
    });
    await this.github.installationCallback();
    response.redirect(303, `${returnTo}?installed=1`);
  }

  @Get('projects/:slug/compare-repos')
  @RouteAction('read', 'read')
  async compareRepos(@Req() request: Request): Promise<CompareRepoListView> {
    return this.github.compareRepos(currentProject(request).id);
  }

  @Post('projects/:slug/compare-repos')
  @RouteAction('administer', 'write')
  @HttpCode(201)
  async addCompareRepo(@Req() request: Request, @Body() body: unknown): Promise<CompareRepoView> {
    const input = parseInput(compareRepoAddInputSchema, body);
    return this.github.addCompareRepo(currentProject(request), input.full_name);
  }

  @Delete('projects/:slug/compare-repos/:id')
  @RouteAction('administer', 'write')
  @HttpCode(204)
  async removeCompareRepo(@Req() request: Request, @Param('id') id: string): Promise<void> {
    await this.github.removeCompareRepo(currentProject(request).id, parseInput(idSchema, id));
  }

  @Post('projects/:slug/sync')
  @RouteAction('administer', 'write')
  @HttpCode(202)
  async sync(@Req() request: Request): Promise<void> {
    await this.github.syncProject(currentProject(request));
  }
}
