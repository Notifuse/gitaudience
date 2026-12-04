import { createDb, profileConnectionString, protectPool } from '@gitaudience/db';
import { findMemberByEmail } from '@gitaudience/db/auth/read';
import { insertLoginLink } from '@gitaudience/db/auth/write';
import { authRules, emailSchema, loginLinkEnvSchema, parseEnv } from '@gitaudience/shared';
import pg from 'pg';
import type { DestinationStream } from 'pino';
import { createLogger } from '../infra/logging/logger.js';
import { LoginSecrets } from './secrets.js';

export interface LoginLinkIo {
  stdout: { write(text: string): void };
  stderr: { write(text: string): void };
  /** Where the logs go instead of stdout (tests). */
  logDestination?: DestinationStream;
  now?: () => Date;
}

const USAGE = 'Usage: gitaudience login-link <email>\n';

/** The link printed in the terminal: the route of the api that opens the session, then the console. */
export function loginLinkUrl(publicUrl: string, token: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/api/auth/link?token=${encodeURIComponent(token)}`;
}

/**
 * `gitaudience login-link <email>` (fiche 10, rescue when the SMTP is down):
 * creates a link token (`login_codes`, `kind = link`, HMAC, 15 minutes,
 * single use) for an active member and prints the link in the terminal,
 * without SMTP. The logs hold only "login-link created" and the id of the
 * member: neither the link, nor the token, nor the address. Returns the exit
 * code: 0, 1 (no active member with this address), 2 (usage).
 */
export async function loginLinkCommand(
  args: readonly string[],
  source: Record<string, string | undefined>,
  io: LoginLinkIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  const env = parseEnv(loginLinkEnvSchema, source);
  const parsed = args.length === 1 ? emailSchema.safeParse(args[0]) : null;
  if (parsed === null || !parsed.success) {
    io.stderr.write(USAGE);
    return 2;
  }
  const email = parsed.data;
  const log = createLogger(env.LOG_LEVEL, 'gitaudience-login-link', io.logDestination);
  const now = (io.now ?? (() => new Date()))();
  const secrets = new LoginSecrets(env.SECRET_KEY);
  const pool = new pg.Pool({
    connectionString: profileConnectionString(env.DATABASE_URL, 'api'),
    max: 1,
    application_name: 'gitaudience-login-link',
  });
  // Its transaction goes through Drizzle: a failed BEGIN must not keep the only client, nor pool.end() wait for ever.
  protectPool(pool);
  try {
    const db = createDb(pool);
    const member = await findMemberByEmail(db, email);
    if (member === null || member.status !== 'active') {
      io.stderr.write(
        'gitaudience login-link: no active member has this address. The api makes ROOT_EMAIL a member when it starts.\n',
      );
      return 1;
    }
    const token = secrets.newToken();
    await db.transaction((tx) =>
      insertLoginLink(tx, {
        email,
        secretHmac: secrets.linkHmac(token),
        expiresAt: new Date(now.getTime() + authRules.linkTtlMs),
        ip: null,
      }),
    );
    log.info({ memberId: member.id }, 'login-link created');
    io.stdout.write(
      [
        'Open this link in your browser within 15 minutes to log in (single use).',
        'It logs in as soon as it is opened: do not paste it into a messaging app, whose link preview would use it.',
        loginLinkUrl(env.PUBLIC_URL, token),
        '',
      ].join('\n'),
    );
    return 0;
  } finally {
    await pool.end();
  }
}
