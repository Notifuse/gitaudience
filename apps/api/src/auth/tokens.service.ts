import type { Executor } from '@gitaudience/db';
import { type ApiTokenRow, type MemberRow, readActiveApiTokens, storedTokenHash } from '@gitaudience/db/auth/read';
import { createApiToken, revokeApiToken } from '@gitaudience/db/auth/write';
import {
  API_TOKEN_PREFIX,
  type ApiTokenCreatedView,
  type ApiTokenListView,
  type ApiTokenView,
  apiTokenCreatedViewSchema,
  apiTokenListViewSchema,
  apiTokenViewSchema,
  DomainError,
  type TokenCreate,
  tokenDisplayPrefix,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { LoginSecrets } from './secrets.js';

function tokenView(row: ApiTokenRow): ApiTokenView {
  return apiTokenViewSchema.parse({
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scope: row.scope,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  });
}

/**
 * MCP tokens (fiche 22, model §2.1; fiche 04, line 12): `ga_live_` and 32
 * random bytes (URL-safe base64), stored as a SHA-256 hash with their
 * visible prefix; the token is returned once, by the creation, and never
 * written nor logged. Revoked, never deleted (`locks.token_id`).
 */
@Injectable()
export class TokensService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LoginSecrets) private readonly secrets: LoginSecrets,
  ) {}

  async list(projectId: number): Promise<ApiTokenListView> {
    return apiTokenListViewSchema.parse({ tokens: (await readActiveApiTokens(this.db, projectId)).map(tokenView) });
  }

  async create(createdBy: MemberRow, input: TokenCreate, projectId: number): Promise<ApiTokenCreatedView> {
    // The same source of randomness as sessions and invitations (32 bytes, URL-safe base64).
    const token = `${API_TOKEN_PREFIX}${this.secrets.newToken()}`;
    const now = this.clock.now();
    const result = await this.uow.run(({ tx }) =>
      createApiToken(
        tx,
        {
          projectId,
          name: input.name,
          prefix: tokenDisplayPrefix(token),
          hash: storedTokenHash(token),
          scope: input.scope,
          createdBy: createdBy.id,
        },
        now,
      ),
    );
    // The creator was removed (#88) or demoted (#89) while the request ran: no token is born of them.
    if ('refusal' in result) throw new DomainError(result.refusal);
    return apiTokenCreatedViewSchema.parse({ ...tokenView(result.row), token });
  }

  async revoke(id: number, projectId: number): Promise<void> {
    const now = this.clock.now();
    const found = await this.uow.run(({ tx }) => revokeApiToken(tx, projectId, id, now));
    if (!found) throw new DomainError('not_found');
  }
}
