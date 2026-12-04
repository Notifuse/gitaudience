import { isDomainError, maskEmailsDeep, type TokenScope, toErrorBody } from '@gitaudience/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';

/** The token of a `/mcp` request, once accepted (model §4.1): its id, project and scope. */
export interface McpCaller {
  tokenId: number;
  projectId: number;
  scope: TokenScope;
}

/**
 * A tool exposed on /mcp (model §4.1, #88): one scope; its input is validated
 * by its zod schema before the handler runs, and its result is parsed by its
 * output schema before it leaves (unknown keys stripped at every level: an
 * output schema uses neither passthrough, nor a record of free values, nor
 * unknown). The handler receives the caller (`locks.token_id`, fiche 14).
 */
export interface McpTool<
  I extends z.ZodObject = z.ZodObject,
  // An object, or a union of objects tried in order (`get_dossier` and its `context_only`, #133).
  O extends z.ZodType<Record<string, unknown>> = z.ZodType<Record<string, unknown>>,
> {
  name: string;
  description: string;
  scope: TokenScope;
  inputSchema: I;
  outputSchema: O;
  /**
   * Declared in `tools/list` as `_meta["anthropic/maxResultSizeChars"]`
   * (model §4.1, #135): the size of answer, in characters, a client keeps
   * whole in the context. Only on the tools of a sub-agent without a reading
   * tool (`get_person`, `get_dossier`).
   */
  maxResultSizeChars?: number;
  /**
   * Runs on the raw arguments **before** the validation of the shape: the
   * place of `contract_changed` (model §4.1, #108), which an old client
   * gets even when another field of its call is invalid.
   */
  checkContract?(args: unknown): void;
  // Method syntax: a tool of a precise schema is a McpTool of the providers' list (bivariant parameters).
  handler(input: z.output<I>, caller: McpCaller): Promise<z.input<O>>;
}

/** A Nest provider that contributes tools (one per business module, fiche 14). */
export interface McpToolProvider {
  tools(): McpTool[];
}

export const MCP_TOOL_PROVIDERS = Symbol('MCP_TOOL_PROVIDERS');

/**
 * Checks the token of each `/mcp` request before any tool (model §4.1,
 * fiche 22): without a token, or with an unknown or revoked one, it raises
 * `unauthenticated` (HTTP 401, the body of the REST). Provided by AuthModule
 * (fiche 01: the token guard is in Auth).
 */
export interface McpAuthenticator {
  authenticate(authorization: string | undefined): Promise<McpCaller>;
}

export const MCP_AUTHENTICATOR = Symbol('MCP_AUTHENTICATOR');

/** `serverInfo` of the `initialize` answer (model §4.1): the installed version. */
export interface McpServerInfo {
  version: string;
}

/** Gives `McpServerInfo` at each request. Provided by InstanceModule. */
export interface McpServerInfoSource {
  serverInfo(): Promise<McpServerInfo>;
}

export const MCP_SERVER_INFO = Symbol('MCP_SERVER_INFO');

/**
 * Checks whether a project is blocked by the 500 free-tier limit before any
 * `/mcp` tool runs (model §4.1, fiche 25). Provided by ProjectsCoreModule.
 */
export interface McpProjectLimitChecker {
  assertMcpAllowed(projectId: number): Promise<void>;
}

export const MCP_PROJECT_LIMIT_CHECKER = Symbol('MCP_PROJECT_LIMIT_CHECKER');

export function toToolResult(value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

/** What the agent gets for an error that is not a DomainError: no detail (#69). */
export const UNEXPECTED_TOOL_ERROR: CallToolResult = {
  isError: true,
  content: [{ type: 'text', text: 'Internal server error' }],
};

/**
 * Model §4.9: the MCP adapter translates a DomainError into `isError` with a
 * structured content carrying the same code as REST. Any other error is
 * reported to `onUnexpected` (server logs) and the agent gets a generic
 * error: its message may carry SQL or personal data. Every text of a result
 * and of an error goes through the email filter (model §4.1, P19: the
 * second barrier of the outputs, #69).
 */
export async function runTool(
  run: () => Promise<Record<string, unknown>>,
  onUnexpected: (error: unknown) => void,
): Promise<CallToolResult> {
  try {
    return toToolResult(maskEmailsDeep(await run()));
  } catch (error) {
    if (!isDomainError(error)) {
      onUnexpected(error);
      return UNEXPECTED_TOOL_ERROR;
    }
    const body = maskEmailsDeep(toErrorBody(error));
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(body) }],
      structuredContent: { ...body },
    };
  }
}
