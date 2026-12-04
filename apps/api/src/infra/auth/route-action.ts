import type { RouteActionName } from '@gitaudience/shared';
import { SetMetadata } from '@nestjs/common';

/**
 * Action and nature declared by every REST route (fiche 10, "Garde de rôle";
 * model §2.1). The action is a row of the role matrix, `public` (open
 * without a session) or `self` (a member's own session and language). The
 * nature is `read` or `write`: a `POST`, `PUT`, `PATCH` or `DELETE` route is
 * always `write`; a `GET` route that writes (login link…) declares `write`.
 * A route without a declaration, or a non-`GET`/`HEAD` route declared `read`,
 * stops the start-up (route-declarations.ts).
 */
export type RouteNature = 'read' | 'write';

export interface RouteDeclaration {
  action: RouteActionName;
  nature: RouteNature;
}

export const ROUTE_ACTION = 'gitaudience:route-action';

export const RouteAction = (action: RouteActionName, nature: RouteNature) =>
  SetMetadata<string, RouteDeclaration>(ROUTE_ACTION, { action, nature });
