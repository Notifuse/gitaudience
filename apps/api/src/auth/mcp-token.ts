import type { Executor } from '@gitaudience/db';
import { findActiveApiToken, storedTokenHash } from '@gitaudience/db/auth/read';
import { touchApiToken } from '@gitaudience/db/auth/write';
import { bearerTokenOf, DomainError } from '@gitaudience/shared';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import type { McpAuthenticator, McpCaller } from '../infra/mcp/mcp-tool.js';
import { CLOCK, DB } from '../infra/tokens.js';

/**
 * The token guard of `/mcp` (fiche 01: AuthModule; model §4.1; fiche 04,
 * line 12): the Bearer token is hashed and read in the database at each
 * request, so a revoked token is refused from the next request on (T22.3).
 * No token, a malformed header, an unknown or a revoked token: the same
 * `unauthenticated` (T14.23). An accepted request writes `last_used_at`, at
 * most once a minute (#88); a failure of that write is logged with the id of
 * the token and does not fail the request.
 */
@Injectable()
export class McpTokenAuth implements McpAuthenticator {
  private readonly logger = new Logger('Mcp');

  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async authenticate(authorization: string | undefined): Promise<McpCaller> {
    const token = bearerTokenOf(authorization);
    if (token === null) throw new DomainError('unauthenticated');
    const found = await findActiveApiToken(this.db, storedTokenHash(token));
    if (found === null) throw new DomainError('unauthenticated');
    try {
      await touchApiToken(this.db, found.id, this.clock.now());
    } catch (error) {
      this.logger.error({ err: error, tokenId: found.id }, 'last_used_at not written');
    }
    return { tokenId: found.id, projectId: found.projectId, scope: found.scope };
  }
}
