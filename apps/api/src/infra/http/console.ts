import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHECK_ORIGIN,
  CONSOLE_ASSETS_PREFIX,
  DomainError,
  isDemoIndexablePage,
  toErrorBody,
} from '@gitaudience/shared';
import { type ArgumentsHost, Catch, type ExceptionFilter, Inject, NotFoundException, Optional } from '@nestjs/common';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { DEMO_MODE } from '../tokens.js';

/** Where the built console lives (fiche 00: static files in the image, served by the api); null: not served. */
export const CONSOLE_DIR = Symbol('CONSOLE_DIR');

/** `check` service origin (`CHECK_ORIGIN`) injected into CSP and `<meta>`. */
export const CONSOLE_CHECK_ORIGIN = Symbol('CONSOLE_CHECK_ORIGIN');

/**
 * Content-Security-Policy header for console HTML responses (fiche 04 threat 25,
 * fiche 26, T04.29): allows the active `check` origin in `img-src` and
 * `connect-src`, `https://gravatar.com` and `https://avatars.githubusercontent.com`
 * in `img-src` only (avatars of real people, #140; left out in demo mode, which
 * shows no avatar), `'unsafe-inline'` for antd CSS-in-JS styles, and blocks
 * frames, objects, and inline scripts.
 */
export function consoleContentSecurityPolicy(checkOrigin: string, demoMode = false): string {
  const avatars = demoMode ? '' : ' https://gravatar.com https://avatars.githubusercontent.com';
  return `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: ${checkOrigin}${avatars}; connect-src 'self' ${checkOrigin}; frame-ancestors 'none'; object-src 'none'; base-uri 'self'`;
}

/** Injects `<meta name="gitaudience-check-origin" content="<origin>">` into `index.html` (fiche 26, T04.29). */
export function injectCheckOriginMeta(html: string, checkOrigin: string): string {
  const tag = `<meta name="gitaudience-check-origin" content="${checkOrigin}">`;
  const closingHead = html.search(/<\/head>/i);
  if (closingHead >= 0) {
    return `${html.slice(0, closingHead)}${tag}${html.slice(closingHead)}`;
  }
  return `${tag}${html}`;
}

/** Paths that are never a file of the console nor `index.html` (fiche 00). */
function isReservedPath(path: string): boolean {
  return (
    path === '/api' ||
    path.startsWith('/api/') ||
    path === '/mcp' ||
    path.startsWith('/mcp/') ||
    // OAuth discovery of MCP clients (#88): a refusal, never a page.
    path === '/.well-known' ||
    path.startsWith('/.well-known/') ||
    path === '/health' ||
    path === '/robots.txt'
  );
}

/**
 * The static files of the console, for a `GET` or `HEAD` outside the routes of
 * the api. In demo mode, files actually served under `CONSOLE_ASSETS_PREFIX`
 * drop `X-Robots-Tag` (fiche 23, T23.21); `/index.html` falls through to
 * `NotFoundFilter` where it keeps `X-Robots-Tag: noindex`.
 */
export function consoleFiles(dir: string, demoMode = false): RequestHandler {
  const serve = express.static(dir, { index: false, fallthrough: true });
  const serveAsset = express.static(dir, {
    index: false,
    fallthrough: true,
    setHeaders: (response) => {
      response.removeHeader('X-Robots-Tag');
    },
  });
  return (request: Request, response: Response, next: NextFunction) => {
    if (
      (request.method !== 'GET' && request.method !== 'HEAD') ||
      isReservedPath(request.path) ||
      request.path === '/index.html'
    ) {
      next();
      return;
    }
    if (demoMode && request.path.startsWith(CONSOLE_ASSETS_PREFIX)) {
      serveAsset(request, response, next);
      return;
    }
    serve(request, response, next);
  };
}

/** The console directory if it holds an `index.html`, else null (development: Vite serves the console). */
export function consoleDirectory(dir: string | null): string | null {
  return dir !== null && existsSync(join(dir, 'index.html')) ? dir : null;
}

/**
 * A request no route matched (fiche 00, T00.12, fiche 04 T04.29, fiche 23 T23.21):
 * under `/api/*` (and the other reserved paths, `/.well-known/*` included),
 * `not_found` (404), never `index.html`; a `GET` or `HEAD` elsewhere receives
 * `index.html` with the injected `<meta name="gitaudience-check-origin">` tag
 * and `Content-Security-Policy` header; any other method, 404. In demo mode,
 * `X-Robots-Tag` is removed if and only if `isDemoIndexablePage(request.path)`.
 */
@Catch(NotFoundException)
export class NotFoundFilter implements ExceptionFilter<NotFoundException> {
  private readonly checkOrigin: string;
  private readonly renderedHtml: string | null;

  constructor(
    @Inject(CONSOLE_DIR) private readonly dir: string | null,
    @Optional() @Inject(CONSOLE_CHECK_ORIGIN) checkOrigin?: string,
    @Optional() @Inject(DEMO_MODE) private readonly demoMode = false,
  ) {
    this.checkOrigin = checkOrigin ?? CHECK_ORIGIN;
    this.renderedHtml =
      this.dir === null
        ? null
        : injectCheckOriginMeta(readFileSync(join(this.dir, 'index.html'), 'utf8'), this.checkOrigin);
  }

  catch(_error: NotFoundException, host: ArgumentsHost): void {
    const request = host.switchToHttp().getRequest<Request>();
    const response = host.switchToHttp().getResponse<Response>();
    const isPage = request.method === 'GET' || request.method === 'HEAD';
    if (this.renderedHtml !== null && isPage && !isReservedPath(request.path)) {
      if (this.demoMode && isDemoIndexablePage(request.path)) {
        response.removeHeader('X-Robots-Tag');
      }
      response
        .status(200)
        .setHeader('Content-Type', 'text/html; charset=utf-8')
        .setHeader('Content-Security-Policy', consoleContentSecurityPolicy(this.checkOrigin, this.demoMode))
        .send(request.method === 'HEAD' ? undefined : this.renderedHtml);
      return;
    }
    response.status(404).json(toErrorBody(new DomainError('not_found')));
  }
}
