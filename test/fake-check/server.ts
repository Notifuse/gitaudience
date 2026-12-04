import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type ServerOptions as HttpsOptions } from 'node:https';
import type { AddressInfo } from 'node:net';
import {
  type CheckPayload,
  type CheckStatus,
  checkRepoUrl,
  compareStrictSemver,
  detectBrowserUpdateLocale,
  type MemberLocale,
  parseStrictSemver,
  type SponsorBanner,
  UPDATES_MAX_BODY_BYTES,
  UPDATES_MAX_RELEASES,
  UPDATES_UPGRADE_URL,
  type UpdateCheckResponse,
  type UpdateRelease,
} from '@gitaudience/shared';
import { type CheckKeyPair, signCheckPayload, TEST_CHECK_KEYPAIR, WRONG_CHECK_KEYPAIR } from './keys.js';

/**
 * Programmable fake `check.gitaudience.com` server (AGENTS.md §7, fiche 26).
 * Shared by integration tests, `make dev`, and e2e tests; never packaged into
 * the production image.
 */

export type FakeCheckFailure =
  | 'http_500'
  | 'http_404'
  | 'timeout'
  | 'malformed_json'
  | 'invalid_schema'
  | 'unsigned'
  | 'wrong_key'
  | 'tampered_payload';

export interface FakeCheckRepoEntry {
  repoId: number;
  ownerId: number;
  stargazerCount: number;
  status: CheckStatus;
  /** Optional override for `repo` in the signed payload (tests mismatch / transfer). */
  signedRepoUrl?: string;
  /** Optional offset in ms applied to `issued_at` relative to `clock()`. */
  issuedAtOffsetMs?: number;
  /** Optional exact ISO string for `issued_at`. */
  issuedAt?: string;
  /** Optional per-repo failure mode. */
  failure?: FakeCheckFailure;
}

export interface FakeCheckRequestLog {
  method: string;
  path: string;
  repo: string | null;
  tz: string | null;
  lang: string | null;
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
}

export interface FakeCheckReleaseEntry extends UpdateRelease {
  translations?: Partial<
    Record<
      Exclude<MemberLocale, 'en'>,
      Partial<Pick<UpdateRelease, 'summary' | 'highlights' | 'before_upgrade' | 'security_note'>>
    >
  >;
}

export type FakeUpdatesFailure = 'http_500' | 'malformed_json' | 'timeout' | 'invalid_url';

export interface FakeCheckOptions {
  port?: number;
  host?: string;
  keyPair?: CheckKeyPair;
  /** Clock for signing `issued_at` (defaults to `() => new Date()`). */
  now?: () => Date;
  /** Optional HTTPS TLS options (for e2e with test CA). */
  https?: HttpsOptions;
  /**
   * Optional secondary HTTPS listener sharing the exact same state and request
   * log (used by e2e: HTTP on loopback for control & Playwright routing, HTTPS
   * on port 443 inside Docker for `check.gitaudience.com`).
   */
  alsoHttps?: { options: HttpsOptions; port: number; host?: string };
  /** Fallback resolver when a repo is not explicitly configured in `repos`. */
  fallback?: (repoUrl: string) => Promise<FakeCheckRepoEntry | null> | FakeCheckRepoEntry | null;
  /** Initial per-repo responses (keyed by full name `owner/name` or normalized URL). */
  repos?: Record<string, FakeCheckRepoEntry>;
  /** Owner IDs granted sponsor status across all their repos (T25.5). */
  sponsorOwnerIds?: Iterable<number>;
  /** Global failure mode applied to every `/v1/check` call. */
  failure?: FakeCheckFailure | null;
  /** Response for `GET /v1/sponsor` (`null` -> 204 No Content). */
  sponsor?: SponsorBanner | null;
  /** Optional failure for `GET /v1/sponsor`. */
  sponsorFailure?: 'http_500' | 'malformed_json' | 'timeout' | null;
  /** Initial release catalog for `POST /v1/updates` (default empty). */
  updatesCatalog?: FakeCheckReleaseEntry[];
  /** Optional failure for `POST /v1/updates`. */
  updatesFailure?: FakeUpdatesFailure | null;
}

export interface FakeCheckEndpoint {
  readonly origin: string;
  readonly publicKeyPem: string;
}

export interface FakeCheckServer {
  readonly origin: string;
  readonly endpoint: FakeCheckEndpoint;
  readonly requests: FakeCheckRequestLog[];
  checkRequests(): FakeCheckRequestLog[];
  sponsorRequests(): FakeCheckRequestLog[];
  updatesRequests(): FakeCheckRequestLog[];
  clearRequests(): void;
  reset(): void;
  setRepo(repoFullNameOrUrl: string, entry: FakeCheckRepoEntry): void;
  deleteRepo(repoFullNameOrUrl: string): void;
  setSponsorOwner(ownerId: number, active: boolean): void;
  setFailure(failure: FakeCheckFailure | null): void;
  setSponsor(banner: SponsorBanner | null): void;
  setSponsorFailure(failure: 'http_500' | 'malformed_json' | 'timeout' | null): void;
  setUpdatesCatalog(releases: FakeCheckReleaseEntry[]): void;
  setUpdatesFailure(failure: FakeUpdatesFailure | null): void;
  setNow(now: () => Date): void;
  close(): Promise<void>;
}

function normalizeRepoKey(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith('https://github.com/')) return trimmed;
  return checkRepoUrl(trimmed);
}

const TINY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#2563EB"/></svg>';

const NOTIFUSE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 480" width="480" height="480" role="img">
  <title>Notifuse</title>
  <path d="M308 70H55A40 40 0 0 0 15 110V425A40 40 0 0 0 55 465H370A40 40 0 0 0 410 425V172" fill="none" stroke="#444C60" stroke-width="30"/>
  <path d="M283.6 354.94H247.58L177.43 239.88V354.94H141.4V180.06H177.43L247.69 295.37V180.06H283.6Z" fill="#444C60"/>
  <circle cx="410" cy="70" r="70" fill="#E91E63"/>
</svg>`;

function readBodyBuffer(req: IncomingMessage, maxBytes?: number): Promise<{ buf: Buffer; tooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (maxBytes !== undefined && total > maxBytes) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve({ buf: Buffer.concat(chunks), tooLarge }));
    req.on('error', reject);
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return readBodyBuffer(req).then(({ buf }) => buf.toString('utf8'));
}

function localizeFakeRelease(release: FakeCheckReleaseEntry, locale: MemberLocale): UpdateRelease {
  const base: UpdateRelease = {
    version: release.version,
    released_at: release.released_at,
    security: release.security,
    security_note: release.security_note,
    summary: release.summary,
    highlights: [...release.highlights],
    before_upgrade: [...release.before_upgrade],
    changelog_url: release.changelog_url,
  };
  if (locale === 'en' || release.translations === undefined) return base;
  const tr = release.translations[locale];
  if (tr === undefined) return base;
  if (typeof tr.summary === 'string' && tr.summary.trim() !== '') base.summary = tr.summary;
  if (Array.isArray(tr.highlights) && tr.highlights.length > 0) base.highlights = [...tr.highlights];
  if (Array.isArray(tr.before_upgrade) && tr.before_upgrade.length > 0) base.before_upgrade = [...tr.before_upgrade];
  if (release.security && typeof tr.security_note === 'string' && tr.security_note.trim() !== '') {
    base.security_note = tr.security_note;
  }
  return base;
}

function buildFakeUpdatesResponse(
  catalog: FakeCheckReleaseEntry[],
  currentVersion: string,
  locale: MemberLocale,
): UpdateCheckResponse {
  const current = parseStrictSemver(currentVersion);
  const sorted = [...catalog]
    .map((release) => ({ release, parsed: parseStrictSemver(release.version) }))
    .filter(
      (entry): entry is { release: FakeCheckReleaseEntry; parsed: NonNullable<ReturnType<typeof parseStrictSemver>> } =>
        entry.parsed !== null,
    )
    .sort((a, b) => compareStrictSemver(b.parsed, a.parsed));

  const newer =
    current === null
      ? []
      : sorted.filter((entry) => compareStrictSemver(entry.parsed, current) > 0).map((e) => e.release);
  const behind = newer.length;
  const security = newer.some((release) => release.security);
  const releases = newer.slice(0, UPDATES_MAX_RELEASES).map((release) => localizeFakeRelease(release, locale));
  const latest = sorted[0]?.release.version ?? current?.canonical ?? currentVersion;
  return {
    current: current?.canonical ?? currentVersion,
    latest,
    update_available: behind > 0,
    behind,
    security,
    upgrade_url: UPDATES_UPGRADE_URL,
    releases,
  };
}

interface ControlConfigBody {
  reset?: boolean;
  repos?: Record<string, FakeCheckRepoEntry>;
  sponsorOwnerIds?: number[];
  failure?: FakeCheckFailure | null;
  sponsor?: SponsorBanner | null;
  sponsorFailure?: 'http_500' | 'malformed_json' | 'timeout' | null;
  updatesCatalog?: FakeCheckReleaseEntry[];
  updatesFailure?: FakeUpdatesFailure | null;
}

export async function startFakeCheck(options: FakeCheckOptions = {}): Promise<FakeCheckServer> {
  const keyPair = options.keyPair ?? TEST_CHECK_KEYPAIR;
  const repos = new Map<string, FakeCheckRepoEntry>();
  for (const [key, entry] of Object.entries(options.repos ?? {})) {
    repos.set(normalizeRepoKey(key), { ...entry });
  }
  const sponsorOwners = new Set<number>(options.sponsorOwnerIds ?? []);
  let globalFailure: FakeCheckFailure | null = options.failure ?? null;
  const initialSponsor: SponsorBanner | null = options.sponsor ?? null;
  let sponsorBanner: SponsorBanner | null = initialSponsor;
  let sponsorFailure: 'http_500' | 'malformed_json' | 'timeout' | null = options.sponsorFailure ?? null;
  const initialUpdatesCatalog: FakeCheckReleaseEntry[] = options.updatesCatalog ? [...options.updatesCatalog] : [];
  let updatesCatalog: FakeCheckReleaseEntry[] = [...initialUpdatesCatalog];
  let updatesFailure: FakeUpdatesFailure | null = options.updatesFailure ?? null;
  let nowFn: () => Date = options.now ?? (() => new Date());
  const requests: FakeCheckRequestLog[] = [];
  const timers = new Set<NodeJS.Timeout>();

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://localhost');
    const path = parsed.pathname;

    // Allow browser CORS on sponsor, updates & logo endpoints (same as real check service).
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (path === '/v1/updates') {
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Access-Control-Max-Age', '86400');
        res.writeHead(204);
        res.end();
        return;
      }
    } else {
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    }

    const logEntry: FakeCheckRequestLog = {
      method: req.method ?? 'GET',
      path,
      repo: parsed.searchParams.get('repo'),
      tz: parsed.searchParams.get('tz'),
      lang: parsed.searchParams.get('lang'),
      headers: { ...req.headers },
    };

    if (req.method === 'GET' && path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'GET' && path === '/__fake/requests') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          requests,
          checkRequests: requests.filter((r) => r.path === '/v1/check'),
          sponsorRequests: requests.filter((r) => r.path === '/v1/sponsor'),
          updatesRequests: requests.filter((r) => r.path === '/v1/updates'),
        }),
      );
      return;
    }

    if (req.method === 'POST' && path === '/__fake/reset') {
      requests.length = 0;
      repos.clear();
      sponsorOwners.clear();
      globalFailure = null;
      sponsorBanner = initialSponsor;
      sponsorFailure = null;
      updatesCatalog = [...initialUpdatesCatalog];
      updatesFailure = null;
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'PUT' && path === '/__fake/config') {
      try {
        const body = JSON.parse(await readBody(req)) as ControlConfigBody;
        if (body.reset === true) {
          requests.length = 0;
          repos.clear();
          sponsorOwners.clear();
          globalFailure = null;
          sponsorBanner = initialSponsor;
          sponsorFailure = null;
          updatesCatalog = [...initialUpdatesCatalog];
          updatesFailure = null;
        }
        if (body.repos !== undefined) {
          for (const [key, entry] of Object.entries(body.repos)) {
            repos.set(normalizeRepoKey(key), { ...entry });
          }
        }
        if (body.sponsorOwnerIds !== undefined) {
          sponsorOwners.clear();
          for (const id of body.sponsorOwnerIds) sponsorOwners.add(id);
        }
        if ('failure' in body) globalFailure = body.failure ?? null;
        if ('sponsor' in body) sponsorBanner = body.sponsor ?? null;
        if ('sponsorFailure' in body) sponsorFailure = body.sponsorFailure ?? null;
        if ('updatesCatalog' in body) updatesCatalog = body.updatesCatalog ? [...body.updatesCatalog] : [];
        if ('updatesFailure' in body) updatesFailure = body.updatesFailure ?? null;
        res.writeHead(204);
        res.end();
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_json' }));
      }
      return;
    }

    if (req.method === 'GET' && path.startsWith('/logos/')) {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(path === '/logos/notifuse.svg' ? NOTIFUSE_SVG : TINY_SVG);
      return;
    }

    if (req.method === 'GET' && path === '/v1/sponsor') {
      requests.push(logEntry);
      if (sponsorFailure === 'http_500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal' }));
        return;
      }
      if (sponsorFailure === 'malformed_json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{not json');
        return;
      }
      if (sponsorFailure === 'timeout') {
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (!res.writableEnded) {
            res.writeHead(504);
            res.end();
          }
        }, 15_000);
        timer.unref();
        timers.add(timer);
        return;
      }
      if (sponsorBanner === null) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(sponsorBanner));
      return;
    }

    if (path === '/v1/updates') {
      if (req.method !== 'POST') {
        requests.push(logEntry);
        res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST, OPTIONS' });
        res.end(JSON.stringify({ error: 'method_not_allowed' }));
        return;
      }
      const { buf, tooLarge } = await readBodyBuffer(req, UPDATES_MAX_BODY_BYTES);
      if (tooLarge) {
        requests.push(logEntry);
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'payload_too_large' }));
        return;
      }
      let rawBody: unknown;
      try {
        rawBody = JSON.parse(buf.toString('utf8'));
      } catch {
        requests.push(logEntry);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_json' }));
        return;
      }
      logEntry.body = rawBody;
      requests.push(logEntry);

      if (updatesFailure === 'http_500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal' }));
        return;
      }
      if (updatesFailure === 'malformed_json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{not json');
        return;
      }
      if (updatesFailure === 'timeout') {
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (!res.writableEnded) {
            res.writeHead(504);
            res.end();
          }
        }, 15_000);
        timer.unref();
        timers.add(timer);
        return;
      }
      if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_body' }));
        return;
      }
      const record = rawBody as Record<string, unknown>;
      const version = typeof record.version === 'string' ? parseStrictSemver(record.version) : null;
      if (version === null) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_version' }));
        return;
      }
      if (record.locale !== undefined && typeof record.locale !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_locale' }));
        return;
      }
      if (record.timezone !== undefined && typeof record.timezone !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_timezone' }));
        return;
      }
      const locale = typeof record.locale === 'string' ? detectBrowserUpdateLocale([record.locale]) : ('en' as const);
      const response = buildFakeUpdatesResponse(updatesCatalog, version.canonical, locale);
      if (updatesFailure === 'invalid_url') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...response, upgrade_url: 'https://evil.example/phish' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
      return;
    }

    if (req.method === 'GET' && path === '/v1/check') {
      requests.push(logEntry);
      const repoParam = parsed.searchParams.get('repo');
      if (!repoParam) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'missing repo' }));
        return;
      }
      const key = normalizeRepoKey(repoParam);
      let entry = repos.get(key) ?? null;
      if (entry === null && options.fallback !== undefined) {
        entry = await options.fallback(key);
      }

      const failure = entry?.failure ?? globalFailure;
      if (failure === 'http_500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream_error' }));
        return;
      }
      if (failure === 'http_404') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      if (failure === 'malformed_json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{not-valid-json');
        return;
      }
      if (failure === 'timeout') {
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (!res.writableEnded) {
            res.writeHead(504);
            res.end();
          }
        }, 15_000);
        timer.unref();
        timers.add(timer);
        return;
      }
      if (failure === 'invalid_schema') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(signCheckPayload({ repo: key, status: 'free' }, keyPair.privateKey)));
        return;
      }

      if (entry === null) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown_repo' }));
        return;
      }

      const effectiveStatus: CheckStatus = sponsorOwners.has(entry.ownerId) ? 'sponsor' : entry.status;
      const issuedAt = entry.issuedAt ?? new Date(nowFn().getTime() + (entry.issuedAtOffsetMs ?? 0)).toISOString();
      const payload: CheckPayload = {
        repo: entry.signedRepoUrl ?? key,
        repo_id: entry.repoId,
        owner_id: entry.ownerId,
        stargazer_count: entry.stargazerCount,
        status: effectiveStatus,
        issued_at: issuedAt,
      };

      if (failure === 'unsigned') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ payload: Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url') }));
        return;
      }

      if (failure === 'wrong_key') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(signCheckPayload(payload, WRONG_CHECK_KEYPAIR.privateKey)));
        return;
      }

      if (failure === 'tampered_payload') {
        const signed = signCheckPayload(payload, keyPair.privateKey);
        const altered: CheckPayload = { ...payload, status: payload.status === 'badge' ? 'sponsor' : 'badge' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            payload: Buffer.from(JSON.stringify(altered), 'utf8').toString('base64url'),
            signature: signed.signature,
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signCheckPayload(payload, keyPair.privateKey)));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  };

  const server: Server = options.https
    ? createHttpsServer(options.https, (req, res) => {
        void handler(req, res);
      })
    : createServer((req, res) => {
        void handler(req, res);
      });

  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  let secondaryServer: Server | null = null;
  if (options.alsoHttps !== undefined) {
    const extra = createHttpsServer(options.alsoHttps.options, (req, res) => {
      void handler(req, res);
    });
    const httpsHost = options.alsoHttps.host ?? host;
    await new Promise<void>((resolve, reject) => {
      extra.once('error', reject);
      extra.listen(options.alsoHttps?.port ?? 443, httpsHost, () => {
        extra.off('error', reject);
        resolve();
      });
    });
    secondaryServer = extra;
  }

  const address = server.address() as AddressInfo;
  const protocol = options.https ? 'https' : 'http';
  const origin = `${protocol}://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}`;

  return {
    origin,
    endpoint: { origin, publicKeyPem: keyPair.publicKeyPem },
    requests,
    checkRequests: () => requests.filter((r) => r.path === '/v1/check'),
    sponsorRequests: () => requests.filter((r) => r.path === '/v1/sponsor'),
    updatesRequests: () => requests.filter((r) => r.path === '/v1/updates'),
    clearRequests: () => {
      requests.length = 0;
    },
    reset: () => {
      requests.length = 0;
      repos.clear();
      sponsorOwners.clear();
      globalFailure = null;
      sponsorBanner = null;
      sponsorFailure = null;
      updatesCatalog = [];
      updatesFailure = null;
    },
    setRepo(repoFullNameOrUrl, entry) {
      repos.set(normalizeRepoKey(repoFullNameOrUrl), { ...entry });
    },
    deleteRepo(repoFullNameOrUrl) {
      repos.delete(normalizeRepoKey(repoFullNameOrUrl));
    },
    setSponsorOwner(ownerId, active) {
      if (active) sponsorOwners.add(ownerId);
      else sponsorOwners.delete(ownerId);
    },
    setFailure(failure) {
      globalFailure = failure;
    },
    setSponsor(banner) {
      sponsorBanner = banner;
    },
    setSponsorFailure(failure) {
      sponsorFailure = failure;
    },
    setUpdatesCatalog(releases) {
      updatesCatalog = [...releases];
    },
    setUpdatesFailure(failure) {
      updatesFailure = failure;
    },
    setNow(now) {
      nowFn = now;
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      if (secondaryServer !== null) {
        await new Promise<void>((resolve, reject) => {
          secondaryServer?.close((error) => (error ? reject(error) : resolve()));
        });
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
