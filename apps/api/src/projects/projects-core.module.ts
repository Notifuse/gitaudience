import { Module } from '@nestjs/common';
import { MCP_PROJECT_LIMIT_CHECKER } from '../infra/mcp/mcp-tool.js';
import { CheckClient } from './check-client.js';
import { EntitlementService } from './entitlement.service.js';
import { ProjectsService } from './projects.service.js';

/** Worker-safe core of ProjectsModule (no HTTP controllers). */
@Module({
  providers: [
    CheckClient,
    EntitlementService,
    ProjectsService,
    { provide: MCP_PROJECT_LIMIT_CHECKER, useExisting: EntitlementService },
  ],
  exports: [ProjectsService, EntitlementService, MCP_PROJECT_LIMIT_CHECKER],
})
export class ProjectsCoreModule {}
