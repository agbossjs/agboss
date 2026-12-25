import type { McpConnect } from "../../app/app-deps.js";

/**
 * How the instance a suite's attempts are rebuilt from connects its MCP servers: not at all (#884). It runs no
 * execution, so it starts no server's process and opens no connection; an attempt connects its own.
 */
export const idleMcpConnect: McpConnect = () => Promise.resolve({ close: () => Promise.resolve() });
