/**
 * Public API of the tools module. Everything outside src/tools imports from here only
 * (lint-enforced); tools never import graph, agents, prompts or routers.
 */
import type { connectMcpServers as connectNow } from "./mcp/connect.js";

export {
  DEFAULT_TOOL_TIMEOUT,
  DEFAULT_MAX_RESULT_SIZE,
  defaultMaxResultSizeOf,
  defineTool,
  ToolTimeoutError,
  type ToolTimeoutErrorOptions,
  type ToolDefinition,
} from "./define-tool.js";

export { ToolRefusal, isToolRefusal, type ToolRefusalOptions } from "./refusal.js";
export { withToolGuide, takenGuideOf, type GuidedValue } from "./guide.js";
export { toolRefusalText, preferInsteadText } from "./tool-texts.js";
export { neutralizedToolText } from "./trust-text.js";
export { preferInsteadLinesOf, describedToolOf, toolParametersOf } from "./tool-prompts.js";
export type { ToolInputOf, ToolOutputOf, UnionToIntersection } from "./tool-io.js";
export { renderToolResult, toolDefinitionOf } from "./langchain.js";
export type {
  AnyTool,
  QuestionToolFacts,
  Tool,
  ToolInvocationContext,
  ToolOutput,
  ToolPromptLink,
} from "./types.js";
export { schemaDifferences } from "./mcp/compat.js";
export type { McpConnections, McpIdentity, TransportFactory } from "./mcp/connect.js";
export type { Env } from "./mcp/resolve.js";
export { withCallIdentity } from "./mcp/call-identity.js";
export {
  isMcpFacade,
  mcpResultValue,
  mcpServer,
  type McpCaller,
  type McpFacade,
  type McpFacadeDefinition,
  type McpServerHandle,
  type McpServerHandleOptions,
  type McpToolRef,
} from "./mcp/facade.js";
import { lazyLoad } from "../infrastructure/clock.js";

/**
 * Connects the MCP servers a workflow uses (see `./mcp/connect.ts`). The MCP SDK is loaded on the
 * first call, never when `@agboss/core` is imported (#195).
 */
export async function connectMcpServers(
  ...args: Parameters<typeof connectNow>
): ReturnType<typeof connectNow> {
  const { connectMcpServers: connect } = await lazyLoad(import("./mcp/connect.js"));
  return connect(...args);
}
