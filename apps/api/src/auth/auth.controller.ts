import {
  type ApiEnv,
  codeRequestSchema,
  codeVerifySchema,
  localeChangeSchema,
  type MemberView,
} from '@gitaudience/shared';
import { Body, Controller, Get, HttpCode, Inject, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { RouteAction } from '../infra/auth/route-action.js';
import { clientIp } from '../infra/http/client-ip.js';
import { parseInput } from '../infra/http/parse-input.js';
import { ENV } from '../infra/tokens.js';
import { AuthService, memberView } from './auth.service.js';
import { MembersService } from './members.service.js';
import { currentMember, sessionToken } from './session.guard.js';
import { clearSessionCookie, setSessionCookie } from './session-cookie.js';

const tokenQuerySchema = z.object({ token: z.string().min(1).max(200) });

/** Where an unusable login link sends the browser: the login screen, which shows `invalid_code`. */
export const INVALID_LINK_REDIRECT = '/login?error=invalid_code';

/** Routes of the login (fiche 10). The request and the verification of a code are open without a session. */
@Controller('api/auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(MembersService) private readonly members: MembersService,
    @Inject(ENV) private readonly env: Pick<ApiEnv, 'TRUST_PROXY'>,
  ) {}

  /** Always the same 202, member or not (fiche 10, T10.2); `rate_limited` beyond the limits. */
  @Post('code')
  @RouteAction('public', 'write')
  @HttpCode(202)
  async requestCode(@Body() body: unknown, @Req() request: Request): Promise<{ status: 'accepted' }> {
    const input = parseInput(codeRequestSchema, body);
    const ip = clientIp(request.socket.remoteAddress, request.headers['x-forwarded-for'], this.env.TRUST_PROXY);
    await this.auth.requestCode(input, ip);
    return { status: 'accepted' };
  }

  @Post('verify')
  @RouteAction('public', 'write')
  @HttpCode(200)
  async verify(
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<MemberView> {
    const input = parseInput(codeVerifySchema, body);
    const ip = clientIp(request.socket.remoteAddress, request.headers['x-forwarded-for'], this.env.TRUST_PROXY);
    const session = await this.auth.verifyCode(input, ip);
    setSessionCookie(response, session.token);
    return memberView(session.member);
  }

  /**
   * The link printed by `gitaudience login-link` (fiche 10): a `GET` that
   * writes (single use), followed by a browser without `Origin`; then the
   * console.
   */
  @Get('link')
  @RouteAction('public', 'write')
  async link(@Query() query: unknown, @Res() response: Response): Promise<void> {
    const parsed = tokenQuerySchema.safeParse(query);
    const session = parsed.success ? await this.auth.useLink(parsed.data.token) : null;
    if (session === null) {
      response.redirect(303, INVALID_LINK_REDIRECT);
      return;
    }
    setSessionCookie(response, session.token);
    response.redirect(303, '/');
  }

  /** The address an invitation link fills in on the login screen. */
  @Get('invitation')
  @RouteAction('public', 'read')
  async invitation(@Query() query: unknown): Promise<{ email: string }> {
    return this.members.invitationAddress(parseInput(tokenQuerySchema, query).token);
  }

  @Get('me')
  @RouteAction('self', 'read')
  me(@Req() request: Request): MemberView {
    return memberView(currentMember(request));
  }

  @Put('me/locale')
  @RouteAction('self', 'write')
  async setLocale(@Body() body: unknown, @Req() request: Request): Promise<MemberView> {
    const { locale } = parseInput(localeChangeSchema, body);
    return this.auth.setLocale(currentMember(request).id, locale);
  }

  @Post('logout')
  @RouteAction('self', 'write')
  @HttpCode(204)
  async logout(@Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<void> {
    const token = sessionToken(request);
    if (token !== null) await this.auth.logout(token);
    clearSessionCookie(response);
  }
}
