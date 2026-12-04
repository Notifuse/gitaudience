import { alertsWrite } from '../../../../packages/db/src/alerts/write.js';
import { catalogWrite } from '../../../../packages/db/src/catalog/write.js';
import { lifecycleWrite } from '../../../../packages/db/src/lifecycle/write.js';
import { runsWrite } from '../../../../packages/db/src/runs/write.js';
import { syncWrite } from '../../../../packages/db/src/sync/write.js';

export const allowed = [syncWrite, catalogWrite, runsWrite, lifecycleWrite, alertsWrite];
