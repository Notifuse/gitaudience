import { describe, expect, it } from 'vitest';
import {
  CONSOLE_ASSETS_PREFIX,
  DEMO_PROJECT_SLUG,
  demoIndexableApiRules,
  demoRobotsTxt,
  isAllowedByRobotsTxt,
  isDemoIndexablePage,
} from './demo-robots.js';

describe('demo indexation rules (fiche 23, T23.21)', () => {
  const indexablePages = [
    '/',
    `/p/${DEMO_PROJECT_SLUG}`,
    `/p/${DEMO_PROJECT_SLUG}/`,
    `/p/${DEMO_PROJECT_SLUG}/overlap`,
    `/p/${DEMO_PROJECT_SLUG}/companies`,
    `/p/${DEMO_PROJECT_SLUG}/companies/acme`,
  ];

  const nonIndexablePages = [
    '/index.html',
    `/p/${DEMO_PROJECT_SLUG}/repos`,
    `/p/${DEMO_PROJECT_SLUG}/repos/42`,
    `/p/${DEMO_PROJECT_SLUG}/geo`,
    `/p/${DEMO_PROJECT_SLUG}/people`,
    `/p/${DEMO_PROJECT_SLUG}/people/42`,
    `/p/${DEMO_PROJECT_SLUG}/stargazers`,
    `/p/${DEMO_PROJECT_SLUG}/settings`,
    `/p/${DEMO_PROJECT_SLUG}/review`,
    `/p/${DEMO_PROJECT_SLUG}/enrichment`,
    `/p/${DEMO_PROJECT_SLUG}/instructions`,
    '/projects/new',
    '/settings',
    '/settings/about',
    '/settings/members',
    '/settings/github',
    '/unknown',
    '/p/other',
    '/p/other/repos',
    // Extra trailing segment after each indexable path.
    '/extra',
    `/p/${DEMO_PROJECT_SLUG}/extra`,
    `/p/${DEMO_PROJECT_SLUG}/repos/42/extra`,
    `/p/${DEMO_PROJECT_SLUG}/repos/42/`,
    `/p/${DEMO_PROJECT_SLUG}/overlap/extra`,
    `/p/${DEMO_PROJECT_SLUG}/geo/extra`,
    `/p/${DEMO_PROJECT_SLUG}/companies/acme/extra`,
    `/p/${DEMO_PROJECT_SLUG}/companies/acme/`,
  ];

  it('T23.21 isDemoIndexablePage matches only the demo dashboard and report screens', () => {
    for (const path of indexablePages) {
      expect(isDemoIndexablePage(path), `expected indexable: ${path}`).toBe(true);
    }
    for (const path of nonIndexablePages) {
      expect(isDemoIndexablePage(path), `expected non-indexable: ${path}`).toBe(false);
    }
    expect(isDemoIndexablePage(`/p/${DEMO_PROJECT_SLUG}/repos/`)).toBe(false);
    expect(isDemoIndexablePage(`/p/${DEMO_PROJECT_SLUG}/companies/`)).toBe(false);
  });

  it('T23.21 demoRobotsTxt never emits Allow: /p/* and obeys RFC 9309 longest-match', () => {
    const robots = demoRobotsTxt();
    expect(robots).toContain('User-agent: *\nDisallow: /\n');
    expect(robots).not.toMatch(/^Allow:\s*\/p\/\*$/m);
    expect(robots).toContain(`Allow: ${CONSOLE_ASSETS_PREFIX}`);
    for (const apiRule of demoIndexableApiRules()) {
      expect(robots).toContain(`Allow: ${apiRule}`);
    }

    for (const path of indexablePages) {
      expect(isAllowedByRobotsTxt(robots, path), `robots should allow ${path}`).toBe(true);
    }
    expect(isAllowedByRobotsTxt(robots, `${CONSOLE_ASSETS_PREFIX}app-123.js`)).toBe(true);
    for (const apiPath of [
      '/api/projects',
      `/api/projects/${DEMO_PROJECT_SLUG}`,
      `/api/projects/${DEMO_PROJECT_SLUG}/reports/dashboard`,
      `/api/projects/${DEMO_PROJECT_SLUG}/reports/overlap`,
      `/api/projects/${DEMO_PROJECT_SLUG}/companies`,
      `/api/projects/${DEMO_PROJECT_SLUG}/companies/acme`,
      '/api/settings/about',
    ]) {
      expect(isAllowedByRobotsTxt(robots, apiPath), `robots should allow API ${apiPath}`).toBe(true);
    }

    for (const path of nonIndexablePages) {
      expect(isAllowedByRobotsTxt(robots, path), `robots should disallow ${path}`).toBe(false);
    }
    for (const apiPath of [
      `/api/projects/${DEMO_PROJECT_SLUG}/people`,
      `/api/projects/${DEMO_PROJECT_SLUG}/people/42`,
      `/api/projects/${DEMO_PROJECT_SLUG}/export.csv`,
      `/api/projects/${DEMO_PROJECT_SLUG}/review`,
      `/api/projects/${DEMO_PROJECT_SLUG}/tokens`,
      `/api/projects/${DEMO_PROJECT_SLUG}/config`,
      `/api/projects/${DEMO_PROJECT_SLUG}/alerts`,
      '/api/members',
      '/api/github/apps',
      '/mcp',
    ]) {
      expect(isAllowedByRobotsTxt(robots, apiPath), `robots should disallow API ${apiPath}`).toBe(false);
    }
  });
});
