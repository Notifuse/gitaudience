import { lifecycleWrite } from '../../../../packages/db/src/lifecycle/write.js';
import { peopleWrite } from '../../../../packages/db/src/people/write.js';
import { runsWrite } from '../../../../packages/db/src/runs/write.js';

export const allowed = [peopleWrite, lifecycleWrite, runsWrite];
