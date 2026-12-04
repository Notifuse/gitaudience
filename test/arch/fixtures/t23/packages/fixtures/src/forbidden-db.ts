// T23.9 fixture: packages/fixtures never reaches the schema of packages/db, nor a value of its index (review G4).
import { db } from '../../db/src/index.js';
import { people } from '../../db/src/schema/index.js';

export const forbiddenDb = [db, people];
