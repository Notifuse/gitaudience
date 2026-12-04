import { z } from 'zod';

/**
 * MCP tokens (fiche 22, model §2.1 and §4.1, stack.md; fiche 04, line 12):
 * Bearer tokens `ga_live_…` of the instance, scope `agent` (enrich) or
 * `read` (query the audience). Only a hash is stored; the token is shown
 * once, when it is created; the beginning of it stays visible (prefix).
 */

export const tokenScopes = ['agent', 'read'] as const;
export type TokenScope = (typeof tokenScopes)[number];

/** Every token the api creates starts with it (stack.md: `ga_live_…`). */
export const API_TOKEN_PREFIX = 'ga_live_';

/** `ga_live_` and the first 4 random characters (maquette V1-Settings: `ga_live_7f3c`). */
const DISPLAY_PREFIX_LENGTH = API_TOKEN_PREFIX.length + 4;

/** The visible beginning of a token, stored as `api_tokens.prefix`. */
export function tokenDisplayPrefix(token: string): string {
  return token.slice(0, DISPLAY_PREFIX_LENGTH);
}

/** A token is far shorter: anything longer is not looked up. */
const BEARER_MAX = 200;

/** The token of an `Authorization: Bearer <token>` header, or null (no header, another scheme, a malformed value). */
export function bearerTokenOf(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = header.trim().match(/^Bearer\s+(\S+)$/i);
  const token = match?.[1];
  if (token === undefined || token.length > BEARER_MAX) return null;
  return token;
}

/** `POST /api/tokens` (owner, `administer`): a name of one line and a scope. */
export const tokenCreateSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\p{Cc}\u2028\u2029]*$/u, 'one line, without control characters'),
  scope: z.enum(tokenScopes),
});
export type TokenCreate = z.infer<typeof tokenCreateSchema>;

/** A token as the screen lists it: never its hash, never the token itself. */
export const apiTokenViewSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  prefix: z.string(),
  scope: z.enum(tokenScopes),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
});
export type ApiTokenView = z.infer<typeof apiTokenViewSchema>;

/** `GET /api/tokens` (`read`): the tokens not revoked, the newest first. */
export const apiTokenListViewSchema = z.object({ tokens: z.array(apiTokenViewSchema) });
export type ApiTokenListView = z.infer<typeof apiTokenListViewSchema>;

/** `POST /api/tokens`: the token in clear, this one time only. */
export const apiTokenCreatedViewSchema = apiTokenViewSchema.extend({ token: z.string() });
export type ApiTokenCreatedView = z.infer<typeof apiTokenCreatedViewSchema>;
