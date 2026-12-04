/**
 * Indexation rules of demo mode (fiche 23, #80, #115, RFC 9309 safe):
 * single source of truth shared by the api (`GET /robots.txt`, `X-Robots-Tag`)
 * and the console (`<meta name="robots" content="noindex">`).
 *
 * Only the dashboard and report screens of the concrete demo project slug
 * (`n8n`) are indexable. `Allow: /p/*` is strictly forbidden because `*`
 * matches `/` in RFC 9309 and would expose `/p/n8n/people/:id`.
 */

/** Concrete slug of the single project in the `demo` scenario (fiche 23). */
export const DEMO_PROJECT_SLUG = 'n8n';

/** Prefix of static assets built by the console (`apps/console`). */
export const CONSOLE_ASSETS_PREFIX = '/assets/';

/**
 * Exact `/api/*` rules allowed in `robots.txt` for the demo report screens.
 * None of these prefix `/api/projects/<slug>/people`, `/export.csv`,
 * `/review`, `/tokens`, or `/mcp`.
 */
export function demoIndexableApiRules(slug: string = DEMO_PROJECT_SLUG): readonly string[] {
  return [
    '/api/projects$',
    `/api/projects/${slug}$`,
    `/api/projects/${slug}/reports/`,
    `/api/projects/${slug}/companies`,
    '/api/settings/about',
  ];
}

/**
 * Returns true if and only if `pathname` (without query string) is an
 * indexable page of the demo for `slug`:
 * - `/`
 * - `/p/<slug>` and `/p/<slug>/`
 * - `/p/<slug>/overlap`
 * - `/p/<slug>/companies` and `/p/<slug>/companies/<single-segment>`
 *
 * Any other route — including `/index.html`, `/p/<slug>/repos`,
 * `/p/<slug>/repos/*`, `/p/<slug>/geo`, `/p/<slug>/people/*`,
 * `/p/<slug>/stargazers`, `/p/<slug>/settings`, `/p/<slug>/review`,
 * `/p/<slug>/enrichment`, `/p/<slug>/instructions`, `/projects/new`,
 * `/settings/*`, or any indexable path followed by an extra segment — returns
 * false.
 */
export function isDemoIndexablePage(pathname: string, slug: string = DEMO_PROJECT_SLUG): boolean {
  const path = pathname.split('?')[0] ?? pathname;
  if (path === '/') return true;
  const prefix = `/p/${slug}`;
  if (path === prefix || path === `${prefix}/`) return true;
  if (!path.startsWith(`${prefix}/`)) return false;
  const rest = path.slice(prefix.length + 1);
  if (rest === 'overlap' || rest === 'companies') return true;
  if (rest.startsWith('companies/')) return isSingleSegment(rest.slice('companies/'.length));
  return false;
}

function isSingleSegment(segment: string): boolean {
  return segment.length > 0 && !segment.includes('/') && segment !== '.' && segment !== '..';
}

/**
 * `GET /robots.txt` content in demo mode (fiche 23, T23.21, #128).
 *
 * Uses the concrete project slug (never `Allow: /p/*`). Adds longer-match
 * `Disallow` rules for sub-paths under `/companies/*` so that an extra
 * segment (e.g. `/p/n8n/companies/acme/extra` or `/p/n8n/companies/acme/`) is
 * also disallowed under RFC 9309 longest-match precedence.
 */
export function demoRobotsTxt(slug: string = DEMO_PROJECT_SLUG): string {
  const lines: string[] = [
    'User-agent: *',
    'Disallow: /',
    'Allow: /$',
    `Allow: /p/${slug}$`,
    `Allow: /p/${slug}/$`,
    `Allow: /p/${slug}/overlap$`,
    `Allow: /p/${slug}/companies$`,
    `Allow: /p/${slug}/companies/*$`,
    `Disallow: /p/${slug}/companies/*/*`,
    `Disallow: /p/${slug}/companies/*/$`,
    `Allow: ${CONSOLE_ASSETS_PREFIX}`,
    ...demoIndexableApiRules(slug).map((rule) => `Allow: ${rule}`),
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Evaluates a `robots.txt` body for `User-agent: *` according to RFC 9309
 * longest-match precedence (on tie, `Allow` wins). Useful for testing `T23.21`.
 */
export function isAllowedByRobotsTxt(robotsTxt: string, pathWithQuery: string): boolean {
  let inStarGroup = false;
  let sawRuleInGroup = false;
  let bestLen = -1;
  let bestAllow = true;

  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (line.length === 0) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === 'user-agent') {
      if (sawRuleInGroup) {
        inStarGroup = false;
        sawRuleInGroup = false;
      }
      if (value === '*') inStarGroup = true;
      continue;
    }
    if (!inStarGroup) continue;
    if (field !== 'allow' && field !== 'disallow') continue;
    sawRuleInGroup = true;
    if (value.length === 0) continue;
    if (!matchesRobotsPattern(value, pathWithQuery)) continue;

    const len = value.length;
    const isAllow = field === 'allow';
    if (len > bestLen || (len === bestLen && isAllow && !bestAllow)) {
      bestLen = len;
      bestAllow = isAllow;
    }
  }
  return bestAllow;
}

function matchesRobotsPattern(pattern: string, path: string): boolean {
  const anchoredEnd = pattern.endsWith('$');
  const body = anchoredEnd ? pattern.slice(0, -1) : pattern;
  const escaped = body.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  const regex = new RegExp(`^${escaped}${anchoredEnd ? '$' : ''}`);
  return regex.test(path);
}
