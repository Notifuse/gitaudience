import { Module } from '@nestjs/common';
import { AlertsController, ReportsController } from './reports.controller.js';
import { ReportsService } from './reports.service.js';
import { ReportsTools } from './reports.tools.js';

/**
 * ReportsModule (fiche 01, fiche 18), api part: the routes of the reports
 * and of the banner of the alerts, reads only. Its job part
 * (`views.refresh_repo_counts`, `ReportsJobsModule`) runs in the worker;
 * `get_audience_stats` (fiche 19, `ReportsTools`, given to McpModule) reads
 * the same counters as the card « Profils visés ».
 */
@Module({
  controllers: [ReportsController, AlertsController],
  providers: [ReportsService, ReportsTools],
  exports: [ReportsService, ReportsTools],
})
export class ReportsModule {}
