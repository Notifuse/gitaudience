// T23.9 fixture: packages/fixtures imports neither apps/, nor test/, nor drizzle-orm, nor pg.
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { seed } from '../../../apps/api/src/entrypoints/seed.js';
import { helper } from '../../../test/support/helper.js';

export const forbidden = [sql, pg, seed, helper];
