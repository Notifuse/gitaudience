import { Module } from '@nestjs/common';
import { DemoJobs } from './demo.jobs.js';

/**
 * Loaded by the worker process only when `DEMO_MODE=true` (fiche 01, fiche 23):
 * handles and schedules the sole queue `demo.reset`.
 */
@Module({
  providers: [DemoJobs],
  exports: [DemoJobs],
})
export class DemoModule {}
