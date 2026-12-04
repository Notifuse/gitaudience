import type { Executor } from '@gitaudience/db';
import type { FixtureStage } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { guardDecision } from './seed.js';
import { buildWorld } from './world/build.js';
import { RecordingJobSink } from './writer/jobs.js';
import { runWriter, type WriterStep } from './writer/writer.js';

const marker = {
  scenario: 'dev',
  seed: 1,
  now: '2026-11-18T00:00:00.000Z',
  stage: 'full',
  generator_version: 1,
} as const;
const empty = { fixture: null, nonEmptyTables: [], githubApp: false };

describe('decision of the guard (T23.10)', () => {
  it('T23.10 empty: written; marked: reset with --reset, refused without; marked with an App: refused; real instance: refused even with --reset', () => {
    expect(guardDecision(empty, false)).toEqual({ action: 'write' });
    expect(guardDecision(empty, true)).toEqual({ action: 'write' });
    expect(guardDecision({ ...empty, fixture: marker }, true)).toEqual({ action: 'reset' });
    expect(guardDecision({ ...empty, fixture: marker, nonEmptyTables: ['people'] }, true)).toEqual({ action: 'reset' });
    expect(guardDecision({ ...empty, fixture: marker }, false)).toEqual({
      action: 'refuse',
      reason: 'marked_without_reset',
    });
    expect(guardDecision({ ...empty, fixture: marker, githubApp: true }, true)).toEqual({
      action: 'refuse',
      reason: 'github_app',
    });
    expect(guardDecision({ ...empty, nonEmptyTables: ['members'] }, false)).toEqual({
      action: 'refuse',
      reason: 'real_instance',
    });
    expect(guardDecision({ ...empty, nonEmptyTables: ['members'] }, true)).toEqual({
      action: 'refuse',
      reason: 'real_instance',
    });
    expect(guardDecision({ ...empty, githubApp: true }, true)).toEqual({ action: 'refuse', reason: 'real_instance' });
  });
});

describe('the writer (fiche 23, simulated timeline)', () => {
  const steps = (log: string[]): WriterStep[] =>
    ([9, 1, 6, 5, 7, 1] as const).map((step, k) => ({
      step,
      fiche: 'test',
      name: `part${k}`,
      run: async () => {
        log.push(`${step}:part${k}`);
      },
    }));

  const run = async (stage: FixtureStage) => {
    const log: string[] = [];
    const world = buildWorld({
      scenario: 'dev',
      seed: 1,
      now: new Date('2026-11-18T00:00:00.000Z'),
      stage,
      people: 60,
    });
    // The fake steps never touch the database.
    const db = {} as Executor;
    const ran = await runWriter({ db, world, jobs: new RecordingJobSink() }, steps(log));
    expect(ran).toEqual(log);
    return log;
  };

  it('runs the parts in the order of the timeline, then of their declaration, up to the last step of the stage', async () => {
    expect(await run('full')).toEqual(['1:part1', '1:part5', '5:part3', '6:part2', '7:part4', '9:part0']);
    expect(await run('calibration')).toEqual(['1:part1', '1:part5', '5:part3', '6:part2']);
    expect(await run('day1')).toEqual(['1:part1', '1:part5', '5:part3']);
  });
});
