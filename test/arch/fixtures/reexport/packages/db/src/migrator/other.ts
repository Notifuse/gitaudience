// T01.2 fixture: another file of the migrator may not import lifecycle/write.ts.
import { recomputeEmployerKeys } from '../lifecycle/write.js';

export const used = recomputeEmployerKeys;
