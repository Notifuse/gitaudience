import { exportFilename, exportQuerySchema } from '@gitaudience/shared';
import { Controller, Get, Inject, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { currentProject } from '../infra/projects/project-context.js';
import { ExportService } from './export.service.js';

/** `GET /api/projects/:slug/export.csv` (fiche 19, model §7, v17 scoped per project). */
@Controller('api/projects/:slug')
export class ExportController {
  constructor(@Inject(ExportService) private readonly exporter: ExportService) {}

  @Get('export.csv')
  @RouteAction('export', 'read')
  async exportCsv(@Req() request: Request, @Query() query: unknown, @Res() response: Response): Promise<void> {
    const project = currentProject(request);
    const prepared = await this.exporter.prepare(parseInput(exportQuerySchema, query), project.id);
    response.status(200);
    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader('Content-Disposition', `attachment; filename="${exportFilename(project.slug)}"`);
    response.setHeader('Cache-Control', 'no-store');
    response.flushHeaders();
    await this.exporter.stream(prepared, response);
  }
}
