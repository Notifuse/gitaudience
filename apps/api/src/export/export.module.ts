import { Module } from '@nestjs/common';
import { ProjectsCoreModule } from '../projects/projects-core.module.js';
import { ExportController } from './export.controller.js';
import { ExportService } from './export.service.js';

/** ExportModule (fiche 01, fiche 19): the CSV of the list, streamed; no `write.ts` (model §2.6). */
@Module({ imports: [ProjectsCoreModule], controllers: [ExportController], providers: [ExportService] })
export class ExportModule {}
