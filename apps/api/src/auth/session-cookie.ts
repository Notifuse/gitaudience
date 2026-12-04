import { authRules, SESSION_COOKIE } from '@gitaudience/shared';
import type { Response } from 'express';

/** The session token of a `Cookie` header, if any (no cookie parser: a single cookie is read). */
export function readSessionCookie(header: string | undefined): string | null {
  if (header === undefined) return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== SESSION_COOKIE) continue;
    const value = part.slice(separator + 1).trim();
    return /^[A-Za-z0-9_-]{20,100}$/.test(value) ? value : null;
  }
  return null;
}

/**
 * The session cookie (model §5): `HttpOnly`, `Secure`, `SameSite=Lax`, the
 * whole origin; its lifetime follows the session (30 days, set again at each
 * use).
 */
export function setSessionCookie(response: Response, token: string): void {
  response.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: authRules.sessionTtlMs,
  });
}

export function clearSessionCookie(response: Response): void {
  response.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
}
