// T23.9 fixture: packages/fixtures may import packages/shared, the read.ts and write.ts of packages/db
// (fixtures/write.ts included), types from the index of packages/db, and Node.
import { readFileSync } from 'node:fs';
import { fixturesWrite } from '../../db/src/fixtures/write.js';
import type { Executor } from '../../db/src/index.js';
import { shared } from '../../shared/src/index.js';

export type AllowedExecutor = Executor;
export const allowed = [fixturesWrite, shared, readFileSync];
