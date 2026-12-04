import { SetMetadata } from '@nestjs/common';

/**
 * Metadata key for routes permitted when a project is blocked by the 500
 * free-tier limit (model §2.1, fiche 25).
 */
export const ALLOW_WHEN_LIMIT_BLOCKED = Symbol('ALLOW_WHEN_LIMIT_BLOCKED');

/**
 * Exempts a `/api/projects/:slug/*` handler from `ProjectLimitGuard` (fiche 25):
 * only the 8 explicit routes listed in the spec carry this decorator.
 */
export const AllowWhenLimitBlocked = () => SetMetadata(ALLOW_WHEN_LIMIT_BLOCKED, true);
