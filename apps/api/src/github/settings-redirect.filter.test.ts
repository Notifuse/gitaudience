import { DomainError, INSTALLATION_RETURN_COOKIE } from '@gitaudience/shared';
import type { ArgumentsHost } from '@nestjs/common';
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { SettingsRedirectFilter, setCallbackReturnTarget } from './settings-redirect.filter.js';

function hostFor(
  redirects: Array<[number, string]>,
  options: { path?: string; cookie?: string } = {},
): { host: ArgumentsHost; request: Request } {
  const request = {
    path: options.path ?? '/api/github/manifest/callback',
    headers: options.cookie === undefined ? {} : { cookie: options.cookie },
  } as unknown as Request;
  const response = { redirect: (status: number, url: string) => redirects.push([status, url]) };
  const host = {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ArgumentsHost;
  return { host, request };
}

describe('the returns of GitHub answer a redirection to Réglages (fiche 11, #85)', () => {
  it('T11.8 a code of the catalog goes as ?error=<code>, any other error as ?error=unexpected, never its text', () => {
    const redirects: Array<[number, string]> = [];
    const filter = new SettingsRedirectFilter();
    filter.catch(new DomainError('github_app_already_connected'), hostFor(redirects).host);
    filter.catch(new DomainError('unauthenticated'), hostFor(redirects).host);
    filter.catch(new Error('connection to the database lost: secret'), hostFor(redirects).host);
    filter.catch('not even an error', hostFor(redirects).host);
    expect(redirects).toEqual([
      [303, '/settings/github?error=github_app_already_connected'],
      [303, '/settings/github?error=unauthenticated'],
      [303, '/settings/github?error=unexpected'],
      [303, '/settings/github?error=unexpected'],
    ]);
  });

  it('T11.8 honors an allowlisted return target from request state or the installation callback cookie, never an external URL', () => {
    const redirects: Array<[number, string]> = [];
    const filter = new SettingsRedirectFilter();

    const fromManifest = hostFor(redirects);
    setCallbackReturnTarget(fromManifest.request, '/projects/new');
    filter.catch(new DomainError('manifest_owner_mismatch'), fromManifest.host);

    const fromInstallCookie = hostFor(redirects, {
      path: '/api/github/installation/callback',
      cookie: `${INSTALLATION_RETURN_COOKIE}=${encodeURIComponent('/projects/new')}`,
    });
    filter.catch(new DomainError('unauthenticated'), fromInstallCookie.host);

    const forgedCookie = hostFor(redirects, {
      path: '/api/github/installation/callback',
      cookie: `${INSTALLATION_RETURN_COOKIE}=${encodeURIComponent('https://evil.example')}`,
    });
    filter.catch(new DomainError('unauthenticated'), forgedCookie.host);

    expect(redirects).toEqual([
      [303, '/projects/new?error=manifest_owner_mismatch'],
      [303, '/projects/new?error=unauthenticated'],
      [303, '/settings/github?error=unauthenticated'],
    ]);
  });
});
