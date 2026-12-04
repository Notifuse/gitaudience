import { Module } from '@nestjs/common';
import { ProjectsCoreModule } from '../projects/projects-core.module.js';
import { CalibrationController, CalibrationService } from './calibration.controller.js';
import { EnrichmentService } from './enrichment.service.js';
import { EnrichmentTools } from './enrichment.tools.js';
import { RequalifyController, RequalifyService } from './requalify.controller.js';
import { ReviewController } from './review.controller.js';
import { ReviewService } from './review.service.js';
import { EnrichmentScreenController, EnrichmentScreenService } from './screen.controller.js';
import { TrimController, TrimService } from './trim.controller.js';

/**
 * EnrichmentModule (fiche 01, fiches 14, 15 and 25), api part: the tools of the
 * agent on /mcp (`EnrichmentTools`, given to McpModule), the screen « À
 * revoir » (`ReviewController`), the two routes of the calibration
 * (`CalibrationController`), the requalification (`RequalifyController`),
 * the screen Enrichissement (`EnrichmentScreenController`), and excess purge
 * routes (`TrimController`). Writes through `enrichment`, `lifecycle` and
 * `runs` only (model §2.6). Its job part (`enrichment.purge_dossiers`,
 * `enrichment.calibration_draw`, `enrichment.trim_excess`) is
 * `EnrichmentJobsModule`, in the worker.
 */
@Module({
  imports: [ProjectsCoreModule],
  controllers: [
    ReviewController,
    CalibrationController,
    RequalifyController,
    EnrichmentScreenController,
    TrimController,
  ],
  providers: [
    EnrichmentService,
    EnrichmentTools,
    ReviewService,
    CalibrationService,
    RequalifyService,
    EnrichmentScreenService,
    TrimService,
  ],
  exports: [EnrichmentService, EnrichmentTools],
})
export class EnrichmentModule {}
