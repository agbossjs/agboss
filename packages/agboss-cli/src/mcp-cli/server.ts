import { envelopeOfCall, PROCESSES, type McpServerOptions, type Serving } from "./call.js";
import { CallQueue } from "./call-queue.js";
import { confinedCwd, escapes, realRoot } from "./confine.js";
import { CallFailure } from "./fresh-run.js";
import { field, isRecord } from "./record.js";
import {
  INVALID_PARAMS,
  JsonRpcError,
  METHOD_NOT_FOUND,
  serveJsonRpc,
  type JsonRpcHandler,
} from "./stdio-jsonrpc.js";
import { problemsOf, toolEntriesOf, type ToolEntry } from "./tool-schemas.js";

/**
 * The MCP server of `agboss mcp-cli` (#1625): initialize, ping, `tools/list` and `tools/call` over the tools
 * `COMMANDS` gives (`tool-schemas.ts`). A call runs the command without a shell, so nothing is escaped, on the code as it
 * is on disk: in a fresh process (`fresh-run.ts`), or in this one when the command reads nothing of the project. It returns
 * the command's envelope. What a dependency prints (dotenv, a driver, a test runner) goes to stderr, so it never puts a byte
 * in the JSON-RPC stream, which is written through the stdout writer taken before.
 */

/** The protocol versions this server speaks, newest first; a client that asks for another is answered with the first. */
export const PROTOCOL_VERSIONS: readonly string[] = ["2025-06-18", "2025-03-26", "2024-11-05"];

/** `tools/call` of one tool: the result MCP returns, the command's envelope in it. */
async function callTool(
  serving: Serving,
  entry: ToolEntry,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const { options } = serving;
  const root = realRoot(options.cwd);
  const cwd = confinedCwd(root, options.cwd, args.cwd);
  if (cwd === undefined)
    throw new JsonRpcError(
      INVALID_PARAMS,
      `${entry.tool.name}: cwd is outside the server's folder`,
    );
  const problems = [...problemsOf(entry, args), ...escapes(root, cwd, entry, args)];
  if (problems.length > 0)
    throw new JsonRpcError(INVALID_PARAMS, `${entry.tool.name}: ${problems.join("; ")}`);
  const envelope = await envelopeOfCall(serving, entry, args, cwd, signal);
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
    isError: !envelope.ok,
  };
}

/** The answer to `initialize`: the protocol version both speak, what the server offers. */
function initializeResult(params: unknown, version: string): Record<string, unknown> {
  const asked = field(params, "protocolVersion");
  return {
    protocolVersion: PROTOCOL_VERSIONS.find((one) => one === asked) ?? PROTOCOL_VERSIONS[0],
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "agboss", version },
  };
}

/** The tool a `tools/call` names and its arguments, or the refusal. */
function callOf(
  params: unknown,
  byName: ReadonlyMap<unknown, ToolEntry>,
): { readonly entry: ToolEntry; readonly args: Record<string, unknown> } {
  const name = field(params, "name");
  const entry = byName.get(name);
  if (entry === undefined)
    throw new JsonRpcError(INVALID_PARAMS, `unknown tool ${typeof name === "string" ? name : "?"}`);
  const args = field(params, "arguments") ?? {};
  if (!isRecord(args)) throw new JsonRpcError(INVALID_PARAMS, "arguments is an object");
  return { entry, args };
}

/** The request handler of the MCP methods the server has. */
export function mcpHandlerOf(
  options: McpServerOptions,
  queues = { server: new CallQueue(1), fresh: new CallQueue(PROCESSES) },
): JsonRpcHandler {
  const entries = toolEntriesOf(options.commands, { readOnly: options.readOnly });
  // taken once, at startup: nothing a call does to its copies, or the process does later, reaches another call
  const trusted: NodeJS.ProcessEnv = { ...(options.io.trustedEnv ?? options.io.env) };
  const told = new Set<string>();
  const byName = new Map<unknown, ToolEntry>(entries.map((one) => [one.tool.name, one]));
  return async (method, params, signal) => {
    if (method === "initialize") return initializeResult(params, options.version);
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: entries.map((one) => one.tool) };
    if (method === "tools/call") {
      const { entry, args } = callOf(params, byName);
      const result = await callTool({ options, trusted, queues, told }, entry, args, signal);
      return result;
    }
    // notifications (`notifications/initialized`, `notifications/cancelled`) are not answered, whatever they are
    if (method.startsWith("notifications/")) return undefined;
    throw new JsonRpcError(METHOD_NOT_FOUND, `method not found: ${method}`);
  };
}

/** Serves MCP on `io.stdin` / `io.stdout` until the input ends: a call that waits then never runs, one that runs has `inputGraceMs`. */
export async function serveMcp(
  options: McpServerOptions,
  input: NodeJS.ReadableStream,
): Promise<void> {
  // the JSON-RPC stream is written through the writer taken here, before any command patches the process's stdout
  const write = options.io.stdout.write.bind(options.io.stdout);
  const queues = { server: new CallQueue(1), fresh: new CallQueue(PROCESSES) };
  const ended = (what: string): CallFailure =>
    new CallFailure("mcp-cli.input-ended", `the client closed the server's input ${what}`);
  await serveJsonRpc({
    input,
    write,
    handle: mcpHandlerOf(options, queues),
    atEnd: {
      graceMs: options.inputGraceMs,
      reason: ended(
        `and this call did not end within ${String(options.inputGraceMs)} ms (--input-grace): it was stopped`,
      ),
      begin: () => {
        queues.fresh.close(ended("before this call began: it did not run"));
      },
    },
  });
}
