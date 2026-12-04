import { generateKeyPairSync, type KeyObject, verify } from 'node:crypto';
import { z } from 'zod';

/**
 * The GitHub App part of the fake GitHub (fiche 11, v17 multi-App): the
 * manifest flow (web form and code conversion), per-App JWT verification,
 * installations, installation tokens and granted repositories (with `owner_id`
 * and `private`).
 */

export const fakeRepositorySchema = z.strictObject({
  id: z.number().int().positive(),
  full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  owner_id: z.number().int().positive().optional(),
  private: z.boolean().default(false),
  description: z.string().nullable().default(null),
  stargazers_count: z.number().int().min(0).default(0),
  topics: z.array(z.string()).default([]),
});

export const fakeInstallationSchema = z.strictObject({
  id: z.number().int().positive(),
  account: z.string(),
  account_id: z.number().int().positive().optional(),
  repository_selection: z.enum(['all', 'selected']).default('selected'),
  suspended_at: z.iso.datetime().nullable().default(null),
  /** Full names of the repositories granted by the installation (all those of the account for `all`). */
  repositories: z.array(z.string()).default([]),
});

export const fakeAppSchema = z.strictObject({
  id: z.number().int().positive().default(424242),
  slug: z.string().default('gitaudience-acme'),
  owner: z.string().default('acme'),
  owner_id: z.number().int().positive().default(900_001),
  owner_type: z.enum(['Organization', 'User']).default('Organization'),
  client_id: z.string().default('Iv1.fakeclientid'),
  /** Codes that the conversion accepts (each once, as GitHub's one-time codes). */
  manifest_codes: z.array(z.string()).default([]),
  /** Whether the converted App has a webhook secret. */
  webhook: z.boolean().default(true),
  installations: z.array(fakeInstallationSchema).default([]),
  /** Repositories GitHub knows (installation listings, `GET /repos/{owner}/{repo}`). */
  repositories: z.array(fakeRepositorySchema).default([]),
  /** Optional `expires_at` returned by `POST /app/installations/:id/access_tokens` (`null` omits the field, #114). */
  token_expires_at: z.iso.datetime().nullable().optional(),
});

export type FakeAppInput = z.input<typeof fakeAppSchema>;
export type FakeApp = z.output<typeof fakeAppSchema>;
export type FakeRepository = z.output<typeof fakeRepositorySchema>;
type FakeInstallation = z.output<typeof fakeInstallationSchema>;

/** An installation token the fake minted: what the worker asked for (T11.6, T11.12). */
export interface MintedToken {
  token: string;
  appId: number;
  installationId: number;
  /** Repository names asked for, or null for all the repositories of the installation. */
  repositories: string[] | null;
  permissions: Record<string, string> | null;
}

/** The secrets the conversion returned: tests check they never leave the worker in clear. */
export interface ConvertedApp {
  code: string;
  clientSecret: string;
  webhookSecret: string | null;
  pem: string;
}

export interface AppReply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export interface AppRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | string[] | undefined>;
  /** Parsed JSON body, or the form fields of a form body. */
  body: unknown;
}

function base64urlJson(part: string): unknown {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

const manifestSchema = z.object({
  name: z.string().optional(),
  url: z.string(),
  redirect_url: z.string(),
  setup_url: z.string().optional(),
  default_permissions: z.record(z.string(), z.string()).optional(),
});

export class FakeAppState {
  private readonly publicKey: KeyObject;
  readonly pem: string;
  apps: FakeApp[] = [fakeAppSchema.parse({})];
  readonly tokens: MintedToken[] = [];
  readonly conversions: ConvertedApp[] = [];
  private usedCodes = new Set<string>();
  /** Setup URL of the App created by the web form (manifest), for the installation page. */
  private setupUrl: string | null = null;
  private counter = 0;

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.publicKey = publicKey;
    this.pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  }

  get app(): FakeApp {
    return this.apps[0] ?? fakeAppSchema.parse({});
  }

  load(input: FakeAppInput | readonly FakeAppInput[] | undefined): void {
    if (input === undefined) {
      this.apps = [fakeAppSchema.parse({})];
    } else if (Array.isArray(input)) {
      this.apps = input.length === 0 ? [fakeAppSchema.parse({})] : input.map((item) => fakeAppSchema.parse(item));
    } else {
      this.apps = [fakeAppSchema.parse(input)];
    }
    this.usedCodes = new Set();
    this.tokens.length = 0;
    this.conversions.length = 0;
  }

  private repositoryIn(app: FakeApp, fullName: string): FakeRepository | undefined {
    return app.repositories.find((repo) => repo.full_name.toLowerCase() === fullName.toLowerCase());
  }

  /** Finds repository metadata across all loaded Apps. */
  repoMetadata(fullName: string): { repo: FakeRepository; ownerId: number } | undefined {
    for (const app of this.apps) {
      const repo = this.repositoryIn(app, fullName);
      if (repo !== undefined) return { repo, ownerId: repo.owner_id ?? app.owner_id };
    }
    return undefined;
  }

  private installationIn(app: FakeApp, id: number): FakeInstallation | undefined {
    return app.installations.find((candidate) => candidate.id === id);
  }

  private granted(app: FakeApp, installation: FakeInstallation): FakeRepository[] {
    if (installation.repository_selection === 'all') {
      const owner = installation.account.toLowerCase();
      return app.repositories.filter((repo) => repo.full_name.split('/')[0]?.toLowerCase() === owner);
    }
    return installation.repositories.flatMap((name) => this.repositoryIn(app, name) ?? []);
  }

  /** Verifies an App JWT (RS256) and returns the matching `FakeApp`, or undefined. */
  private appForJwt(headers: AppRequest['headers']): FakeApp | undefined {
    const header = headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
    const parts = header.slice('Bearer '.length).split('.');
    const [head, payload, signature] = parts;
    if (parts.length !== 3 || head === undefined || payload === undefined || signature === undefined) return undefined;
    const headJson = z.object({ alg: z.literal('RS256') }).safeParse(base64urlJson(head));
    const claims = z
      .object({ iss: z.union([z.string(), z.number()]), iat: z.number(), exp: z.number() })
      .safeParse(base64urlJson(payload));
    if (!headJson.success || !claims.success) return undefined;
    if (claims.data.exp <= claims.data.iat || claims.data.exp - claims.data.iat > 600) return undefined;
    const matched = this.apps.find((candidate) => String(candidate.id) === String(claims.data.iss));
    if (matched === undefined) return undefined;
    return verify('RSA-SHA256', Buffer.from(`${head}.${payload}`), this.publicKey, Buffer.from(signature, 'base64url'))
      ? matched
      : undefined;
  }

  private tokenOf(headers: AppRequest['headers']): MintedToken | undefined {
    const header = headers.authorization;
    if (typeof header !== 'string') return undefined;
    const value = header.replace(/^(token|Bearer|bearer) /, '');
    return this.tokens.find((token) => token.token === value);
  }

  /** Installation id associated with the request's installation token, or undefined. */
  installationIdOfToken(headers: AppRequest['headers']): number | undefined {
    return this.tokenOf(headers)?.installationId;
  }

  private repoJson(app: FakeApp, repo: FakeRepository) {
    return {
      id: repo.id,
      full_name: repo.full_name,
      name: repo.full_name.split('/')[1],
      owner: { id: repo.owner_id ?? app.owner_id, login: repo.full_name.split('/')[0] },
      description: repo.description,
      stargazers_count: repo.stargazers_count,
      topics: repo.topics,
      private: repo.private,
    };
  }

  private installationJson(app: FakeApp, installation: FakeInstallation) {
    return {
      id: installation.id,
      app_id: app.id,
      account: { id: installation.account_id ?? app.owner_id, login: installation.account },
      repository_selection: installation.repository_selection,
      suspended_at: installation.suspended_at,
    };
  }

  /** Answers the App routes, or undefined for another route. */
  handle(request: AppRequest): AppReply | undefined {
    const { method, path } = request;

    const conversion = path.match(/^\/app-manifests\/([^/]+)\/conversions$/);
    if (method === 'POST' && conversion?.[1] !== undefined) {
      const code = decodeURIComponent(conversion[1]);
      const matched = this.apps.find((candidate) => candidate.manifest_codes.includes(code));
      if (matched === undefined || this.usedCodes.has(code)) {
        return { status: 404, body: { message: 'Not Found' } };
      }
      this.usedCodes.add(code);
      this.counter += 1;
      const converted: ConvertedApp = {
        code,
        clientSecret: `fake-client-secret-${this.counter}-${code}`,
        webhookSecret: matched.webhook ? `fake-webhook-secret-${this.counter}` : null,
        pem: this.pem,
      };
      this.conversions.push(converted);
      return {
        status: 201,
        body: {
          id: matched.id,
          slug: matched.slug,
          name: matched.slug,
          owner: { id: matched.owner_id, login: matched.owner, type: matched.owner_type },
          client_id: matched.client_id,
          client_secret: converted.clientSecret,
          webhook_secret: converted.webhookSecret,
          pem: converted.pem,
          permissions: { metadata: 'read', contents: 'write' },
          events: [],
        },
      };
    }

    if (path === '/app/installations' && method === 'GET') {
      const app = this.appForJwt(request.headers);
      if (app === undefined) return { status: 401, body: { message: 'A JSON web token could not be decoded' } };
      return { status: 200, body: app.installations.map((installation) => this.installationJson(app, installation)) };
    }

    const tokens = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (method === 'POST' && tokens?.[1] !== undefined) {
      const app = this.appForJwt(request.headers);
      if (app === undefined) return { status: 401, body: { message: 'A JSON web token could not be decoded' } };
      const installation = this.installationIn(app, Number(tokens[1]));
      if (installation === undefined) return { status: 404, body: { message: 'Not Found' } };
      if (installation.suspended_at !== null)
        return { status: 403, body: { message: 'This installation has been suspended' } };
      const body = z
        .object({
          repositories: z.array(z.string()).optional(),
          permissions: z.record(z.string(), z.string()).optional(),
        })
        .safeParse(request.body ?? {});
      if (!body.success) return { status: 422, body: { message: 'Invalid request' } };
      const grantedNames = this.granted(app, installation).map((repo) => repo.full_name.split('/')[1]?.toLowerCase());
      const asked = body.data.repositories;
      if (asked?.some((name) => !grantedNames.includes(name.toLowerCase()))) {
        return {
          status: 422,
          body: {
            message:
              'There is at least one repository that does not exist or is not accessible to the parent installation.',
          },
        };
      }
      this.counter += 1;
      const minted: MintedToken = {
        token: `ghs_fake${this.counter}`,
        appId: app.id,
        installationId: installation.id,
        repositories: asked === undefined ? null : [...asked],
        permissions: body.data.permissions ?? null,
      };
      this.tokens.push(minted);
      const expiresAt = app.token_expires_at === undefined ? '2099-01-01T00:00:00Z' : app.token_expires_at;
      return {
        status: 201,
        body: {
          token: minted.token,
          ...(expiresAt === null ? {} : { expires_at: expiresAt }),
          permissions: minted.permissions ?? { metadata: 'read', contents: 'write' },
          repository_selection: asked === undefined ? installation.repository_selection : 'selected',
        },
      };
    }

    if (path === '/installation/repositories' && method === 'GET') {
      const token = this.tokenOf(request.headers);
      if (token === undefined) return { status: 401, body: { message: 'Bad credentials' } };
      const app = this.apps.find((candidate) => candidate.id === token.appId);
      const installation = app === undefined ? undefined : this.installationIn(app, token.installationId);
      if (app === undefined || installation === undefined) return { status: 404, body: { message: 'Not Found' } };
      const names = token.repositories?.map((name) => name.toLowerCase());
      const all = this.granted(app, installation).filter(
        (repo) => names === undefined || names.includes(repo.full_name.split('/')[1]?.toLowerCase() ?? ''),
      );
      const perPage = Math.min(100, Number(request.query.get('per_page') ?? '30') || 30);
      const page = Math.max(1, Number(request.query.get('page') ?? '1') || 1);
      const slice = all.slice((page - 1) * perPage, page * perPage);
      return {
        status: 200,
        body: { total_count: all.length, repositories: slice.map((repo) => this.repoJson(app, repo)) },
      };
    }

    const repoPath = path.match(/^\/repos\/([^/]+\/[^/]+)$/);
    if (method === 'GET' && repoPath?.[1] !== undefined) {
      const fullName = decodeURIComponent(repoPath[1]);
      for (const app of this.apps) {
        const repo = this.repositoryIn(app, fullName);
        if (repo !== undefined) return { status: 200, body: this.repoJson(app, repo) };
      }
      return undefined;
    }

    // The web pages of GitHub the browser of the owner opens (make dev, e2e).
    const form = path.match(/^\/(?:organizations\/([^/]+)\/)?settings\/apps\/new$/);
    if (method === 'POST' && form !== null) {
      const fields = z.object({ manifest: z.string() }).safeParse(request.body);
      const manifest = fields.success ? manifestSchema.safeParse(JSON.parse(fields.data.manifest)) : undefined;
      if (manifest === undefined || !manifest.success) return { status: 422, body: { message: 'Invalid manifest' } };
      this.counter += 1;
      const code = `fake-manifest-code-${this.counter}`;
      const asked = form[1] ?? this.app.owner;
      const matchedIdx = this.apps.findIndex((candidate) => candidate.owner.toLowerCase() === asked.toLowerCase());
      const targetIdx = Math.max(0, matchedIdx);
      const primary = this.apps[targetIdx] ?? this.app;
      const owner =
        primary.repositories
          .map((repo) => repo.full_name.split('/')[0] ?? '')
          .find((login) => login.toLowerCase() === asked.toLowerCase()) ?? asked;
      const slug = (manifest.data.name ?? primary.slug)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      const updated: FakeApp = { ...primary, owner, slug, manifest_codes: [...primary.manifest_codes, code] };
      this.apps = this.apps.map((item, idx) => (idx === targetIdx ? updated : item));
      this.setupUrl = manifest.data.setup_url ?? null;
      const target = new URL(manifest.data.redirect_url);
      target.searchParams.set('code', code);
      const state = request.query.get('state');
      if (state !== null) target.searchParams.set('state', state);
      return { status: 302, body: null, headers: { location: target.toString() } };
    }

    const install = path.match(/^\/apps\/([^/]+)\/installations\/new$/);
    if (method === 'GET' && install !== null) {
      const slug = decodeURIComponent(install[1] ?? '');
      const targetAppIndex = Math.max(
        0,
        this.apps.findIndex((candidate) => candidate.slug === slug),
      );
      const targetApp = this.apps[targetAppIndex] ?? this.app;
      let installation = targetApp.installations.find(
        (candidate) => candidate.account.toLowerCase() === targetApp.owner.toLowerCase(),
      );
      if (installation === undefined) {
        this.counter += 1;
        installation = fakeInstallationSchema.parse({
          id: 9000 + this.counter,
          account: targetApp.owner,
          account_id: targetApp.owner_id,
          repository_selection: 'selected',
          repositories: targetApp.repositories
            .filter((repo) => repo.full_name.split('/')[0]?.toLowerCase() === targetApp.owner.toLowerCase())
            .map((repo) => repo.full_name),
        });
        const updated: FakeApp = { ...targetApp, installations: [...targetApp.installations, installation] };
        this.apps = this.apps.map((candidate, index) => (index === targetAppIndex ? updated : candidate));
      }
      if (this.setupUrl === null) return { status: 200, body: { message: 'installed' } };
      const target = new URL(this.setupUrl);
      target.searchParams.set('installation_id', String(installation.id));
      target.searchParams.set('setup_action', 'install');
      return { status: 302, body: null, headers: { location: target.toString() } };
    }

    return undefined;
  }

  /** Changes an installation across any loaded App (the owner changes its settings on GitHub). */
  updateInstallation(id: number, change: Partial<z.input<typeof fakeInstallationSchema>>): void {
    this.apps = this.apps.map((app) => ({
      ...app,
      installations: app.installations.map((installation) =>
        installation.id === id ? fakeInstallationSchema.parse({ ...installation, ...change }) : installation,
      ),
    }));
  }
}
