import {
  INSTALLATION_RETURN_COOKIE,
  isDomainError,
  type ManifestReturnTarget,
  manifestReturnTargets,
  toErrorBody,
} from '@gitaudience/shared';
import { type ArgumentsHost, Catch, type ExceptionFilter, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';

/** Default return path after a GitHub callback: Settings › GitHub Apps (fiche 11, #131). */
export const DEFAULT_GITHUB_RETURN_PATH: ManifestReturnTarget = '/settings/github';

const returnTargetByRequest = new WeakMap<Request, ManifestReturnTarget>();

/** Attaches a validated `return_to` target so error redirects return to the caller's screen. */
export function setCallbackReturnTarget(request: Request, target: ManifestReturnTarget): void {
  returnTargetByRequest.set(request, target);
}

/** Extracts an allowlisted return target from the short installation callback cookie, or null. */
export function readInstallationReturnCookie(request: Request): ManifestReturnTarget | null {
  const header = request.headers.cookie;
  if (typeof header !== 'string' || header === '') return null;
  for (const part of header.split(';')) {
    const [rawName, ...rest] = part.trim().split('=');
    if (rawName !== INSTALLATION_RETURN_COOKIE) continue;
    const rawValue = rest.join('=');
    try {
      const decoded = decodeURIComponent(rawValue);
      const matched = manifestReturnTargets.find((target) => target === decoded);
      if (matched !== undefined) return matched;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * The returns of GitHub are browser navigations (fiche 11, #85): they always
 * answer a 303 redirect to the allowlisted return path (`/projects/new` or
 * `/settings/github`), never JSON. A domain error code goes as `?error=<code>`,
 * any other error as `?error=unexpected`.
 */
@Catch()
export class SettingsRedirectFilter implements ExceptionFilter {
  private readonly logger = new Logger('Github');

  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    if (isDomainError(error) && (error.code === 'demo_read_only' || error.code === 'demo_preparing')) {
      response.status(error.status).json(toErrorBody(error));
      return;
    }
    let code = 'unexpected';
    if (isDomainError(error)) code = error.code;
    else
      this.logger.error({ errorName: error instanceof Error ? error.name : typeof error }, 'return of GitHub failed');
    const target =
      returnTargetByRequest.get(request) ??
      (request.path.endsWith('/installation/callback') ? readInstallationReturnCookie(request) : null) ??
      DEFAULT_GITHUB_RETURN_PATH;
    response.redirect(303, `${target}?error=${code}`);
  }
}
