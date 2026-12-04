import { getAudienceStatsInputSchema, getAudienceStatsOutputSchema } from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { McpTool, McpToolProvider } from '../infra/mcp/mcp-tool.js';
import { ReportsService } from './reports.service.js';

/**
 * The tool of ReportsModule on /mcp (scope `read`, fiche 19, #96, #107):
 * `get_audience_stats`, the figures of the dashboard computed at the call,
 * with the counters of each active target profile.
 */
@Injectable()
export class ReportsTools implements McpToolProvider {
  constructor(@Inject(ReportsService) private readonly reports: ReportsService) {}

  tools(): McpTool[] {
    const stats: McpTool<typeof getAudienceStatsInputSchema, typeof getAudienceStatsOutputSchema> = {
      name: 'get_audience_stats',
      description:
        'The figures of the audience now (no input): stargazers, suspects, audience (suspects excluded), new in 30 days, people enriched, pending, to review, skipped, in error, with an employer, distinct companies; and for each active target profile (by id) its name and its people by level (high, medium, low, unknown, scores up to date), stale (scores to recompute) and unscored; the six add up to the audience.',
      scope: 'read',
      inputSchema: getAudienceStatsInputSchema,
      outputSchema: getAudienceStatsOutputSchema,
      handler: (_input, caller) => this.reports.audienceStats(caller),
    };
    return [stats];
  }
}
