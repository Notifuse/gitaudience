import { z } from 'zod';

/**
 * Environment variables, validated at start-up (stack.md, fiche 00).
 * Each process parses only its own variables; the master SECRET_KEY is removed
 * before exposing the shared environment to application modules.
 */

const required = z.string().trim().min(1);

const databaseUrl = z
  .string()
  .trim()
  .regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL');

const booleanString = z.enum(['true', 'false']).transform((value) => value === 'true');

/**
 * SECRET_KEY: 32 random bytes in standard base64 (44
 * characters with padding), as `openssl rand -base64 32` prints them. The
 * check decodes, counts 32 bytes, re-encodes and compares, so that a damaged
 * value that a lenient decoder would accept is refused. Messages never
 * repeat the value.
 */
const base64Secret = z
  .string()
  .trim()
  .refine(isBase64Of32Bytes, 'must be 32 random bytes in base64 (openssl rand -base64 32)');

// atob and btoa exist in Node and in browsers: packages/shared keeps no runtime dependency.
function isBase64Of32Bytes(value: string): boolean {
  let decoded: string;
  try {
    decoded = atob(value);
  } catch {
    return false;
  }
  return decoded.length === 32 && btoa(decoded) === value;
}

/**
 * SMTP (fiche 00): host, port and sender are required; username and password
 * are optional but go together (neither: sending without authentication).
 */
const smtpEnv = {
  SMTP_HOST: required,
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535),
  SMTP_USERNAME: required.optional(),
  SMTP_PASSWORD: required.optional(),
  SMTP_FROM_EMAIL: z.email(),
  SMTP_FROM_NAME: required.default('GitAudience'),
  SMTP_USE_TLS: booleanString.default(true),
};

function smtpCredentialsTogether(
  env: { SMTP_USERNAME?: string | undefined; SMTP_PASSWORD?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (env.SMTP_USERNAME !== undefined && env.SMTP_PASSWORD === undefined) {
    ctx.addIssue({ code: 'custom', path: ['SMTP_PASSWORD'], message: 'required when SMTP_USERNAME is set' });
  }
  if (env.SMTP_PASSWORD !== undefined && env.SMTP_USERNAME === undefined) {
    ctx.addIssue({ code: 'custom', path: ['SMTP_USERNAME'], message: 'required when SMTP_PASSWORD is set' });
  }
}

/**
 * `PUBLIC_URL` (fiche 00, #83): https, or http for the host `localhost` or
 * `127.0.0.1` only (development, tests), because the session cookie is
 * `Secure`: over http elsewhere no session would hold. The message names the
 * rule, never the value.
 */
const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1']);
const publicUrl = z.string().refine(
  (value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HTTP_HOSTS.has(url.hostname));
  },
  { message: 'must be an https URL (http only for localhost or 127.0.0.1): the session cookie is Secure' },
);

/**
 * Where GitHub is (fiche 11, fiche 00, #85): `GITHUB_URL`, the web pages the
 * browser of the owner opens (creation of the App by manifest,
 * installation), read by the api; `GITHUB_API_URL`, the REST api, called by
 * the worker only (it sends there the manifest code and the JWT of the App,
 * and receives the secrets). Both default to github.com; development and
 * tests point them to the fake GitHub (`test/fake-github`, AGENTS.md §7).
 * The rule is on the parsed URL: https, or http only for a development host
 * (`localhost`, `127.0.0.1`, a name ending in `.localhost` or `.test`, the
 * compose service `fake-github`); never credentials in the URL. The message
 * names the rule, never the value.
 */
function isDevelopmentHost(hostname: string): boolean {
  return (
    LOCAL_HTTP_HOSTS.has(hostname) ||
    hostname === 'fake-github' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.test')
  );
}

function isGithubUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username !== '' || url.password !== '') return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && isDevelopmentHost(url.hostname));
}

const githubUrl = (fallback: string) =>
  z
    .string()
    .trim()
    .refine(isGithubUrl, {
      message:
        'must be an https URL without credentials (http only for localhost, 127.0.0.1, *.localhost, *.test or fake-github)',
    })
    .transform((value) => value.replace(/\/+$/, ''))
    .default(fallback);

const logLevel = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info');

/*
 * The `check` service (fiche 00, fiche 26, #119, #138) is not configurable: its
 * single `(URL, Ed25519 public key)` pair is hardcoded in
 * `apps/api/src/projects/check-endpoints.ts`. No `CHECK_TARGET`,
 * `CHECK_SERVICE_URL` nor `CHECK_PUBLIC_URL` variable exists; any such
 * variable in the environment is ignored.
 */

const migrateEnvSchemaBase = z.object({
  DATABASE_URL: databaseUrl,
  LOG_LEVEL: logLevel,
});

/**
 * `gitaudience seed` (fiche 23): the worker role (`gitaudience`),
 * whose rights do not change; only when it writes to the database.
 */
const seedEnvSchemaBase = z.object({
  DATABASE_URL: databaseUrl,
  LOG_LEVEL: logLevel,
});

/**
 * `gitaudience login-link <email>` (fiche 10): run in the container of the
 * api (`docker compose exec api …`), with its role, its `PUBLIC_URL` and its
 * `SECRET_KEY`; no SMTP.
 */
const loginLinkEnvSchemaBase = z.object({
  DATABASE_URL: databaseUrl,
  PUBLIC_URL: publicUrl,
  SECRET_KEY: base64Secret,
  LOG_LEVEL: logLevel,
});

const apiEnvSchemaBase = z
  .object({
    DATABASE_URL: databaseUrl,
    PUBLIC_URL: publicUrl,
    ROOT_EMAIL: z
      .string()
      .trim()
      .transform((value) => value.toLowerCase())
      .pipe(z.email()),
    SECRET_KEY: base64Secret,
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    LOG_LEVEL: logLevel,
    GITHUB_URL: githubUrl('https://github.com'),
    /** `false`: `GET /api/settings/about` returns `checkForUpdates: false` for all users (fiche 00, 22, 26, #88, #153). */
    RELEASE_CHECK_ENABLED: booleanString.default(true),
    ...smtpEnv,
  })
  .superRefine(smtpCredentialsTogether);

const workerEnvSchemaBase = z
  .object({
    DATABASE_URL: databaseUrl,
    PUBLIC_URL: publicUrl,
    SECRET_KEY: base64Secret,
    LOG_LEVEL: logLevel,
    GITHUB_API_URL: githubUrl('https://api.github.com'),
    ...smtpEnv,
  })
  .superRefine(smtpCredentialsTogether);

/**
 * Demo mode API env (fiche 00, fiche 23): only `DATABASE_URL` and `PUBLIC_URL`
 * are required; no `ROOT_EMAIL`, `SECRET_KEY`, nor SMTP.
 */
const demoApiEnvSchemaBase = z
  .object({
    DATABASE_URL: databaseUrl,
    PUBLIC_URL: publicUrl,
    DEMO_MODE: z.literal('true').transform(() => true as const),
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    LOG_LEVEL: logLevel,
    SECRET_KEY: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    if (env.SECRET_KEY !== undefined)
      ctx.addIssue({ code: 'custom', path: ['SECRET_KEY'], message: 'must not be set when DEMO_MODE=true' });
  })
  .transform(({ SECRET_KEY: _secretKey, ...rest }) => rest);

/**
 * Demo mode worker env (fiche 00, fiche 23): `DEMO_SEED` and `DEMO_RESET_CRON`
 * optional with defaults; refuses to start if `SECRET_KEY` is provided.
 */
const demoWorkerEnvSchemaBase = z
  .object({
    DATABASE_URL: databaseUrl,
    PUBLIC_URL: publicUrl,
    DEMO_MODE: z.literal('true').transform(() => true as const),
    DEMO_SEED: z.coerce.number().int().min(1).default(1),
    DEMO_RESET_CRON: required.default('0 4 * * *'),
    LOG_LEVEL: logLevel,
    SECRET_KEY: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    if (env.SECRET_KEY !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['SECRET_KEY'], message: 'must not be set when DEMO_MODE=true' });
    }
  })
  .transform(({ SECRET_KEY: _secretKey, ...rest }) => rest);

/**
 * Checks whether `DEMO_MODE=true` is requested (fiche 00, fiche 23). Any value
 * other than empty/`false`/`true` throws `InvalidEnvError(['DEMO_MODE'], ...)`.
 */
export function isDemoModeEnv(source: Record<string, string | undefined>): boolean {
  const raw = source.DEMO_MODE;
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new InvalidEnvError(['DEMO_MODE'], '- DEMO_MODE: must be true or false');
}

const postgresFields = z.object({
  PGHOST: required,
  PGPORT: z.coerce.number().int().min(1).max(65_535).default(5432),
  PGDATABASE: required,
  PGUSER: required,
  POSTGRES_PASSWORD: z.string().min(1),
});
const postgresKeys = ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'POSTGRES_PASSWORD'] as const;

/** Normalize either an external URL or structured Compose credentials, never both. */
function withDatabase<S extends z.ZodType>(schema: S) {
  return z.preprocess((source, ctx) => {
    if (source === null || typeof source !== 'object' || Array.isArray(source)) return source;
    const record = Object.fromEntries(Object.entries(source));
    const structured = postgresKeys.some((key) => record[key] !== undefined && record[key] !== '');
    if (!structured) return record;
    if (record.DATABASE_URL !== undefined && record.DATABASE_URL !== '') {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: 'use DATABASE_URL or structured PostgreSQL settings, not both',
      });
      return z.NEVER;
    }
    const parsed = postgresFields.safeParse(record);
    if (!parsed.success) {
      for (const issue of parsed.error.issues)
        ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
      return z.NEVER;
    }
    const pg = parsed.data;
    const host = pg.PGHOST.includes(':') && !pg.PGHOST.startsWith('[') ? `[${pg.PGHOST}]` : pg.PGHOST;
    record.DATABASE_URL = `postgres://${encodeURIComponent(pg.PGUSER)}:${encodeURIComponent(pg.POSTGRES_PASSWORD)}@${host}:${pg.PGPORT}/${encodeURIComponent(pg.PGDATABASE)}`;
    for (const key of postgresKeys) delete record[key];
    return record;
  }, schema);
}

export const migrateEnvSchema = withDatabase(migrateEnvSchemaBase);
export const seedEnvSchema = withDatabase(seedEnvSchemaBase);
export const loginLinkEnvSchema = withDatabase(loginLinkEnvSchemaBase);
export const apiEnvSchema = withDatabase(apiEnvSchemaBase);
export const workerEnvSchema = withDatabase(workerEnvSchemaBase);
export const demoApiEnvSchema = withDatabase(demoApiEnvSchemaBase);
export const demoWorkerEnvSchema = withDatabase(demoWorkerEnvSchemaBase);

export type MigrateEnv = z.infer<typeof migrateEnvSchema>;
export type SeedEnv = z.infer<typeof seedEnvSchema>;
export type LoginLinkEnv = z.infer<typeof loginLinkEnvSchema>;
export type ApiEnv = z.infer<typeof apiEnvSchema>;
export type WorkerEnv = z.infer<typeof workerEnvSchema>;
export type DemoApiEnv = z.infer<typeof demoApiEnvSchema>;
export type DemoWorkerEnv = z.infer<typeof demoWorkerEnvSchema>;

export class InvalidEnvError extends Error {
  readonly variables: readonly string[];

  constructor(variables: readonly string[], details: string) {
    super(`Invalid or missing environment variables: ${variables.join(', ')}\n${details}`);
    this.name = 'InvalidEnvError';
    this.variables = variables;
  }
}

/** Parses an environment; the error names the variables, never their values. */
export function parseEnv<S extends z.ZodType>(schema: S, source: Record<string, string | undefined>): z.infer<S> {
  // Empty strings count as missing: Compose passes unset variables as "".
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== undefined && value !== ''));
  const result = schema.safeParse(cleaned);
  if (result.success) return result.data;
  const variables = [...new Set(result.error.issues.map((issue) => String(issue.path[0] ?? '(root)')))];
  const details = result.error.issues.map((issue) => `- ${issue.path.join('.')}: ${issue.message}`).join('\n');
  throw new InvalidEnvError(variables, details);
}
