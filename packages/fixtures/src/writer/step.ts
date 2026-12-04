import type { Executor } from '@gitaudience/db';
import type { World } from '../world/types.js';
import type { RecordingJobSink } from './jobs.js';

/** The steps of the simulated timeline (fiche 23, see writer.ts). */
export type TimelineStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export type RunTx = <T>(fn: (tx: Executor) => Promise<T>) => Promise<T>;

export interface WriterContext {
  /** The database (pool-backed for `seed`, or the single transaction for `demo.reset`). */
  db: Executor;
  /** Runs `fn` inside a short transaction for `seed`, or directly on the outer transaction for `demo.reset`. */
  tx?: RunTx;
  world: World;
  /** Where the write functions send their jobs (nothing goes into pg-boss). */
  jobs: RecordingJobSink;
}

/** Transaction runner for a writer step: uses `ctx.tx` when provided, else opens `ctx.db.transaction`. */
export function runTx(ctx: Pick<WriterContext, 'db' | 'tx'>): RunTx {
  return ctx.tx ?? ((fn) => ctx.db.transaction(fn));
}

/** A part of the writer: one step of the simulated timeline, brought by one fiche. */
export interface WriterStep {
  step: TimelineStep;
  /** The fiche that brings this part of the writer. */
  fiche: string;
  name: string;
  run(ctx: WriterContext): Promise<void>;
}
