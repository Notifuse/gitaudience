import { upsertRootMember } from '@gitaudience/db/auth/write';
import type { ApiEnv } from '@gitaudience/shared';
import { Inject, Injectable, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { RouteDeclarationsModule } from '../infra/auth/route-declarations.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { MCP_AUTHENTICATOR } from '../infra/mcp/mcp-tool.js';
import { CLOCK, DEMO_MODE, ENV } from '../infra/tokens.js';
import { AuthController } from './auth.controller.js';
import { AuthService, CodeRequestLimiter, CodeVerifyLimiter } from './auth.service.js';
import { McpTokenAuth } from './mcp-token.js';
import { MembersController } from './members.controller.js';
import { MembersService } from './members.service.js';
import { SessionGuard } from './session.guard.js';
import { TokensController } from './tokens.controller.js';
import { TokensService } from './tokens.service.js';

/**
 * `ROOT_EMAIL` is an owner at every start of the api (model §2.1, fiche 10,
 * T10.5): the upsert runs before the api listens. There is no state
 * "without a member".
 */
@Injectable()
export class RootMember implements OnModuleInit {
  private readonly logger = new Logger('Auth');

  constructor(
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Partial<Pick<ApiEnv, 'ROOT_EMAIL'>>,
    @Inject(DEMO_MODE) private readonly demoMode: boolean,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.demoMode || this.env.ROOT_EMAIL === undefined) return;
    const rootEmail = this.env.ROOT_EMAIL;
    const member = await this.uow.run(({ tx }) => upsertRootMember(tx, rootEmail, this.clock.now()));
    this.logger.log({ memberId: member.id }, 'root member ready');
  }
}

/**
 * AuthModule (fiche 01, fiche 10), in the api: codes, sessions, invitations,
 * the session and role guard of every route, the in-memory limits, the MCP
 * tokens and the token guard of `/mcp` (fiche 22, exported as
 * `MCP_AUTHENTICATOR` for McpModule). Needs the MailOutbox (MailModule) and
 * `SECRET_KEY`, which only the api holds.
 */
@Module({
  imports: [RouteDeclarationsModule],
  controllers: [AuthController, MembersController, TokensController],
  providers: [
    CodeRequestLimiter,
    CodeVerifyLimiter,
    AuthService,
    MembersService,
    TokensService,
    RootMember,
    { provide: APP_GUARD, useClass: SessionGuard },
    { provide: MCP_AUTHENTICATOR, useClass: McpTokenAuth },
  ],
  exports: [MCP_AUTHENTICATOR],
})
export class AuthModule {}
