// T01.2 fixture: the step of migrate may import lifecycle/write.ts (recomputeEmployerKeys), no other write.ts.
import { recomputeEmployerKeys } from '../lifecycle/write.js';
import { peopleWrite } from '../people/write.js';

export const used = [recomputeEmployerKeys, peopleWrite];
