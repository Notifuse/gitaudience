import { describe, expect, it } from 'vitest';
import { parseSeedArgs, SeedArgsError, today } from './seed.js';

const clock = () => new Date('2026-11-20T15:42:10.000Z');

describe('arguments of gitaudience seed (fiche 23)', () => {
  it('defaults: seed 1, now = the current time truncated to the day (UTC), stage full, to db', () => {
    expect(parseSeedArgs(['--scenario', 'dev'], clock)).toEqual({
      scenario: 'dev',
      seed: 1,
      reset: false,
      now: new Date('2026-11-20T00:00:00.000Z'),
      stage: 'full',
      to: 'db',
      out: undefined,
      check: false,
    });
    expect(today(clock)).toEqual(new Date('2026-11-20T00:00:00.000Z'));
  });

  it('reads every option', () => {
    const args = parseSeedArgs(
      ['--scenario', 'perf', '--seed', '7', '--reset', '--now', '2026-12-01T00:00:00Z', '--stage', 'day1', '--check'],
      clock,
    );
    expect(args).toMatchObject({ scenario: 'perf', seed: 7, reset: true, stage: 'day1', check: true });
    expect(args.now).toEqual(new Date('2026-12-01T00:00:00.000Z'));
    expect(parseSeedArgs(['--scenario', 'demo', '--to', 'fake-github', '--out', 'w.json'], clock)).toMatchObject({
      to: 'fake-github',
      out: 'w.json',
    });
  });

  it.each([
    [[]],
    [['--scenario', 'prod']],
    [['--scenario', 'dev', '--seed', '-1']],
    [['--scenario', 'dev', '--stage', 'half']],
    [['--scenario', 'dev', '--now', 'yesterday']],
    [['--scenario', 'dev', '--to', 'fake-github']],
    [['--scenario', 'perf', '--to', 'fake-github', '--out', 'w.json']],
    // Review G10: an empty or non-decimal seed, and options without effect.
    [['--scenario', 'dev', '--seed', '']],
    [['--scenario', 'dev', '--seed', '1.5']],
    [['--scenario', 'dev', '--seed', '0x10']],
    [['--scenario', 'dev', '--to', 'fake-github', '--out', 'w.json', '--reset']],
    [['--scenario', 'dev', '--to', 'fake-github', '--out', 'w.json', '--check']],
    [['--scenario', 'dev', '--out', 'w.json']],
    [['--scenario', 'dev', '--unknown']],
    [['--scenario', 'dev', 'extra']],
  ])('refuses %j with the usage', (argv) => {
    expect(() => parseSeedArgs(argv, clock)).toThrow(SeedArgsError);
    expect(() => parseSeedArgs(argv, clock)).toThrow('Usage: gitaudience seed');
  });
});
