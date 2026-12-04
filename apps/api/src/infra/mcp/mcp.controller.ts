import { DomainError, validationIssues } from '@gitaudience/shared';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { All, Controller, Inject, Logger, Optional, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { RouteAction } from '../auth/route-action.js';
import { DEMO_MODE } from '../tokens.js';
import {
  MCP_AUTHENTICATOR,
  MCP_PROJECT_LIMIT_CHECKER,
  MCP_SERVER_INFO,
  MCP_TOOL_PROVIDERS,
  type McpAuthenticator,
  type McpCaller,
  type McpProjectLimitChecker,
  type McpServerInfo,
  type McpServerInfoSource,
  type McpTool,
  type McpToolProvider,
  runTool,
} from './mcp-tool.js';

/** The JSON Schema of a tool input, as `tools/list` gives it: an object schema (MCP `Tool.inputSchema`). */
const toolInputJsonSchema = z.looseObject({ type: z.literal('object') });

/** The `_meta` key by which Claude Code keeps an answer of this size whole (model §4.1, #135). */
const MAX_RESULT_SIZE_META = 'anthropic/maxResultSizeChars';

function listed(tool: McpTool): Tool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: toolInputJsonSchema.parse(z.toJSONSchema(tool.inputSchema, { io: 'input' })),
    ...(tool.maxResultSizeChars === undefined ? {} : { _meta: { [MAX_RESULT_SIZE_META]: tool.maxResultSizeChars } }),
  };
}

/**
 * MCP over Streamable HTTP, stateless (stack.md): one server and one
 * transport per request. Each request is authenticated by its Bearer token
 * before anything else (model §4.1, fiche 22); `/mcp` answers `tools/list`
 * and `tools/call` itself (#88): the tools of the scope of the token only,
 * `forbidden_scope` for the other scope, `validation` for a refused input,
 * the result parsed by its output schema.
 */
@Controller('mcp')
export class McpController {
  private readonly logger = new Logger('Mcp');

  constructor(
    @Inject(MCP_TOOL_PROVIDERS) private readonly providers: McpToolProvider[],
    @Inject(MCP_AUTHENTICATOR) private readonly authenticator: McpAuthenticator,
    @Inject(MCP_SERVER_INFO) private readonly info: McpServerInfoSource,
    @Optional() @Inject(MCP_PROJECT_LIMIT_CHECKER) private readonly limitChecker: McpProjectLimitChecker | undefined,
    @Inject(DEMO_MODE) private readonly demoMode: boolean,
  ) {}

  private createServer(caller: McpCaller, info: McpServerInfo): Server {
    const server = new Server({ name: 'gitaudience', version: info.version }, { capabilities: { tools: {} } });
    const tools = this.providers.flatMap((provider) => provider.tools());
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: tools.filter((tool) => tool.scope === caller.scope).map(listed),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const tool = tools.find((candidate) => candidate.name === request.params.name);
      // A fixed message: the name received is never echoed (it could carry an address, revue de l'étape 4).
      if (tool === undefined) throw new McpError(ErrorCode.InvalidParams, 'Unknown tool');
      return runTool(
        async () => {
          if (tool.scope !== caller.scope) throw new DomainError('forbidden_scope');
          // Provisional: the old contract is recognised after the scope, before the validation of the shape.
          tool.checkContract?.(request.params.arguments ?? {});
          const input = tool.inputSchema.safeParse(request.params.arguments ?? {});
          // `details.issues` (model §4.2, §4.9): a path read against the schema and the message of the rule, never the
          // value sent, an unknown key nor a key of a record (its segment becomes `*`).
          if (!input.success) {
            throw new DomainError('validation', { issues: validationIssues(input.error, tool.inputSchema) });
          }
          // Free-tier project limit check (model §4.1, fiche 25): blocks all `agent` and `read` tools when `used > 500`.
          if (this.limitChecker !== undefined) await this.limitChecker.assertMcpAllowed(caller.projectId);
          // The output schema strips unknown keys at every level; a refused result is an unexpected error.
          return tool.outputSchema.parse(await tool.handler(input.data, caller));
        },
        (error) => this.logger.error({ err: error, tool: tool.name }, 'MCP tool failed'),
      );
    });
    return server;
  }

  // /mcp authenticates by Bearer token, without a session (model §4.1): `public` for the
  // session guard; the token is checked here, before the server reads the request.
  @Post()
  @RouteAction('public', 'write')
  async handle(@Req() request: Request, @Res() response: Response): Promise<void> {
    if (this.demoMode) throw new DomainError('demo_read_only');
    // Unknown or revoked: `unauthenticated`, answered by DomainErrorFilter (HTTP 401, REST body; T14.23, T22.3).
    const caller = await this.authenticate(request, response);
    const server = this.createServer(caller, await this.info.serverInfo());
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    response.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response, request.body);
  }

  /** Stateless server: no SSE stream, no session to delete. */
  @All()
  @RouteAction('public', 'write')
  async methodNotAllowed(@Req() request: Request, @Res() response: Response): Promise<void> {
    if (this.demoMode) throw new DomainError('demo_read_only');
    await this.authenticate(request, response);
    response
      .status(405)
      .set('Allow', 'POST')
      .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  }

  /**
   * The token guard; a refusal also carries `WWW-Authenticate: Bearer` (RFC
   * 6750, #88), without `resource_metadata`: no OAuth discovery is announced.
   */
  private async authenticate(request: Request, response: Response): Promise<McpCaller> {
    try {
      return await this.authenticator.authenticate(request.headers.authorization);
    } catch (error) {
      response.set('WWW-Authenticate', 'Bearer realm="gitaudience"');
      throw error;
    }
  }
}
