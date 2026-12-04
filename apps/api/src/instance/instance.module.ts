import { Module } from '@nestjs/common';
import { MCP_SERVER_INFO } from '../infra/mcp/mcp-tool.js';
import { InstanceController } from './instance.controller.js';
import { InstanceService } from './instance.service.js';

/**
 * InstanceModule (fiche 01, fiche 22, #153), in the api: global instance
 * settings (`GET /api/settings/about`, fixture marker). Writes only
 * `instance/write.ts`; project settings belong to ProjectsModule.
 */
@Module({
  controllers: [InstanceController],
  providers: [InstanceService, { provide: MCP_SERVER_INFO, useExisting: InstanceService }],
  exports: [InstanceService, MCP_SERVER_INFO],
})
export class InstanceModule {}
