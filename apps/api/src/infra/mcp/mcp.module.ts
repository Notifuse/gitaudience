import { type DynamicModule, Module, type ModuleMetadata, type Type } from '@nestjs/common';
import { McpController } from './mcp.controller.js';
import { MCP_TOOL_PROVIDERS, type McpToolProvider } from './mcp-tool.js';

export interface McpModuleOptions {
  /** Modules of the tool providers, and the module that exports `MCP_AUTHENTICATOR` (AuthModule). */
  imports?: ModuleMetadata['imports'];
  toolProviders: Type<McpToolProvider>[];
}

/** Mounts /mcp with the tools of the given providers, behind the token check (`MCP_AUTHENTICATOR`). */
@Module({})
export class McpModule {
  static register(options: McpModuleOptions): DynamicModule {
    return {
      module: McpModule,
      imports: options.imports ?? [],
      controllers: [McpController],
      providers: [
        ...options.toolProviders,
        {
          provide: MCP_TOOL_PROVIDERS,
          useFactory: (...providers: McpToolProvider[]) => providers,
          inject: options.toolProviders,
        },
      ],
    };
  }
}
