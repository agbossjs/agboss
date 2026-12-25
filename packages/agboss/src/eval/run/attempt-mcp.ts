import { AsyncLocalStorage } from "node:async_hooks";
import { connectConfigured } from "../../app/app-deps-parts.js";
import type { BuildOptions, McpConnect } from "../../app/app-deps.js";
import { McpError } from "../../core/error-families/remote-errors.js";
import type { McpCaller, McpServerHandle } from "../../tools/index.js";
import { idleMcpConnect } from "./idle-mcp.js";

/**
 * The MCP servers of an attempt (#884). The handles of a workflow are its assembly's, one for every instance rebuilt
 * from it, so with `--concurrency` above 1 — or two suites of `--all` in different modes — attempts would bind and
 * unbind each other's callers. Each attempt keeps its callers in its async context instead; the shared handle only
 * asks the attempt that calls.
 */

type Handle = McpServerHandle<string>;

const attempts = new AsyncLocalStorage<Map<Handle, McpCaller>>();

/** Runs `work`, and everything it starts, with MCP callers of its own. */
export const withOwnMcp = <T>(work: () => Promise<T>): Promise<T> => attempts.run(new Map(), work);

/** The caller of a shared handle: the calling attempt's; outside an attempt, or after its close, none. */
const callerOf =
  (handle: Handle): McpCaller =>
  (tool, args, signal) => {
    const own = attempts.getStore()?.get(handle);
    return own === undefined
      ? Promise.reject(new McpError.Unavailable({ isNotExecuted: true }))
      : own(tool, args, signal);
  };

/** `connect`, its callers kept for the attempt it runs in. */
export const ownMcpConnect =
  (connect: McpConnect): McpConnect =>
  (bundle, ...rest) => {
    const own = attempts.getStore();
    if (own === undefined) throw new Error("ownMcpConnect: outside an eval attempt");
    const mcpServers = bundle.mcpServers.map((handle): Handle => ({
      ...handle,
      bind: (caller, tools) => {
        if (caller === undefined) own.delete(handle);
        else {
          own.set(handle, caller);
          handle.bind(callerOf(handle), tools);
        }
      },
    }));
    return connect({ ...bundle, mcpServers }, ...rest);
  };

/** How the application's servers are connected when nothing is frozen: as given (a test's stubs), else as configured. */
export const configuredMcpOf = ({ connectMcp, transport }: BuildOptions): McpConnect =>
  connectMcp === undefined || connectMcp === idleMcpConnect
    ? connectConfigured(transport)
    : connectMcp;
