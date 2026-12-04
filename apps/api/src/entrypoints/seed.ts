import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createDb, profileConnectionString, protectPool } from '@gitaudience/db';
import {
  fakeGithubScenario,
  InvariantsError,
  NowBeforeRecordError,
  runSeed,
  type SeedOptions,
  SeedRefusedError,
  type SeedResult,
} from '@gitaudience/fixtures';
import { fixtureScenarios, fixtureStages, InvalidEnvError, parseEnv, seedEnvSchema } from '@gitaudience/shared';
import pg from 'pg';
import { z } from 'zod';

/**
 * `gitaudience seed` (fiche 23): coherent fictitious data, a sub-command of
 * the single image like `migrate`. With `--to db` (default) it writes with
 * the role `gitaudience` of `DATABASE_URL`, behind the guard; with
 * `--to fake-github` it writes the state of the fake GitHub in `--out` and
 * touches no database.
 *
 * gitaudience seed --scenario <dev|demo|perf> --seed <n> [--reset] [--now <ISO date>]
 *   [--stage <day1|calibration|full>] [--to <db|fake-github>] [--out <file>] [--check]
 */

const DAY_MS = 86_400_000;

export class SeedArgsError extends Error {
  constructor(details: string) {
    super(`gitaudience seed: ${details}\n${USAGE}`);
    this.name = 'SeedArgsError';
  }
}

export const USAGE =
  'Usage: gitaudience seed --scenario <dev|demo|perf> [--seed <n>] [--reset] [--now <ISO date>] ' +
  '[--stage <day1|calibration|full>] [--to <db|fake-github>] [--out <file>] [--check]';

const argsSchema = z
  .object({
    scenario: z.enum(fixtureScenarios),
    // Decimal digits only: `--seed ''` or `0x10` would otherwise give another world silently (review G10).
    seed: z
      .string()
      .regex(/^\d+$/, 'a decimal integer')
      .transform(Number)
      .pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER))
      .default(1),
    reset: z.boolean().default(false),
    now: z.iso.datetime({ offset: true }).optional(),
    stage: z.enum(fixtureStages).default('full'),
    to: z.enum(['db', 'fake-github']).default('db'),
    out: z.string().min(1).optional(),
    check: z.boolean().default(false),
  })
  .superRefine((args, context) => {
    if (args.to === 'fake-github' && args.out === undefined) {
      context.addIssue({ code: 'custom', path: ['out'], message: '--to fake-github needs --out <file>' });
    }
    if (args.to === 'fake-github' && args.reset) {
      context.addIssue({ code: 'custom', path: ['reset'], message: '--reset has no effect with --to fake-github' });
    }
    if (args.to === 'fake-github' && args.check) {
      context.addIssue({ code: 'custom', path: ['check'], message: '--check has no effect with --to fake-github' });
    }
    if (args.to === 'db' && args.out !== undefined) {
      context.addIssue({ code: 'custom', path: ['out'], message: '--out is for --to fake-github' });
    }
    if (args.to === 'fake-github' && args.scenario === 'perf') {
      context.addIssue({ code: 'custom', path: ['to'], message: '--to fake-github is for the dev and demo scenarios' });
    }
  });

export interface SeedArgs {
  scenario: SeedOptions['scenario'];
  seed: number;
  reset: boolean;
  now: Date;
  stage: SeedOptions['stage'];
  to: 'db' | 'fake-github';
  out: string | undefined;
  check: boolean;
}

/** The current time truncated to the day (UTC): the default `--now`. */
export function today(clock: () => Date): Date {
  return new Date(Math.floor(clock().getTime() / DAY_MS) * DAY_MS);
}

export function parseSeedArgs(argv: readonly string[], clock: () => Date): SeedArgs {
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: [...argv],
      options: {
        scenario: { type: 'string' },
        seed: { type: 'string' },
        reset: { type: 'boolean' },
        now: { type: 'string' },
        stage: { type: 'string' },
        to: { type: 'string' },
        out: { type: 'string' },
        check: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    throw new SeedArgsError(error instanceof Error ? error.message : String(error));
  }
  const parsed = argsSchema.safeParse(values);
  if (!parsed.success) {
    throw new SeedArgsError(
      parsed.error.issues.map((issue) => `--${issue.path.join('.')}: ${issue.message}`).join('; '),
    );
  }
  const args = parsed.data;
  return { ...args, now: args.now === undefined ? today(clock) : new Date(args.now), out: args.out };
}

export interface SeedCommandDeps {
  clock: () => Date;
  print: (line: string) => void;
}

const defaultDeps: SeedCommandDeps = {
  clock: () => new Date(),
  print: (line) => process.stdout.write(`${line}\n`),
};

/** Errors whose message is the whole answer (no stack): bad arguments, refusal of the guard, invariant gaps. */
const knownErrors = [SeedArgsError, SeedRefusedError, InvariantsError, NowBeforeRecordError, InvalidEnvError];

function summary(result: SeedResult): string {
  const { meta } = result.world;
  return [
    `gitaudience seed: scenario ${meta.scenario}, seed ${meta.seed}, now ${meta.now.toISOString()}, stage ${meta.stage}`,
    `  ${result.reset ? 'previous fictitious data deleted; ' : ''}${result.world.personCount} people in the world`,
    `  writer parts run: ${result.steps.length === 0 ? 'none yet (each fiche from 10 to 21 adds its part)' : result.steps.join(', ')}`,
    `  jobs recorded (never sent to pg-boss): ${result.jobs.length}`,
    `  checkInvariants: ${result.invariantsChecked ? 'passed' : 'skipped (perf, without --check)'}`,
    '  marker instance_settings.fixture set',
  ].join('\n');
}

/** Runs the sub-command; returns the exit code (0, or 1 with a message on a known error). */
export async function seedCommand(
  argv: readonly string[],
  source: Record<string, string | undefined>,
  deps: SeedCommandDeps = defaultDeps,
): Promise<number> {
  try {
    const args = parseSeedArgs(argv, deps.clock);
    if (args.to === 'fake-github') {
      const file = fakeGithubScenario(args);
      await writeFile(args.out ?? '', `${JSON.stringify(file)}\n`);
      deps.print(
        `gitaudience seed: state of the fake GitHub written to ${args.out} (${file.world.users.length} users, ` +
          `${file.world.repositories.length} repositories); no database touched`,
      );
      return 0;
    }
    const env = parseEnv(seedEnvSchema, source);
    const pool = new pg.Pool({ connectionString: profileConnectionString(env.DATABASE_URL, 'seed'), max: 2 });
    pool.on('error', () => undefined);
    // A connection lost while a client is checked out (database dropped or restarted): the query in flight
    // fails and the error goes up from runSeed; neither the event of the client crashes the process nor a
    // client kept by a failed BEGIN makes pool.end() wait for ever.
    protectPool(pool);
    try {
      const result = await runSeed(createDb(pool), args);
      deps.print(summary(result));
      return 0;
    } finally {
      await pool.end();
    }
  } catch (error) {
    if (knownErrors.some((type) => error instanceof type)) {
      deps.print((error as Error).message); // every known error is an Error (classes above)
      return 1;
    }
    throw error;
  }
}
