import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { format } from "node:util";
import type { CommandSpec } from "../cli/command-spec.js";
import type { CliIo } from "../cli/context.js";
import type { Envelope } from "../cli/envelope.js";
import {
  INVALID_PARAMS,
  JsonRpcError,
  METHOD_NOT_FOUND,
  serveJsonRpc,
  type JsonRpcHandler,
} from "./stdio-jsonrpc.js";
import { argvOf, problemsOf, toolEntriesOf, type ToolEntry } from "./tool-schemas.js";

/**
 * The MCP server of `agboss mcp-cli` (#1625): initialize, ping, `tools/list` and `tools/call` over the tools
 * `COMMANDS` gives (`tool-schemas.ts`). A call runs the command in this process (`runCli` with captured streams, no shell,
 * so nothing to escape) and returns its envelope; for its duration the process's own `stdout.write` and `console.log`
 * / `info` / `debug` go to stderr, so a dependency that prints (dotenv, a driver, a test runner) can never put a
 * byte in the JSON-RPC stream, which is written through the stdout writer taken before.
 */

/** The protocol versions this server speaks, newest first; a client that asks for another is answered with the first. */
export const PROTOCOL_VERSIONS: readonly string[] = ["2025-06-18", "2025-03-26", "2024-11-05"];

export interface McpServerOptions {
  readonly commands: Readonly<Record<string, CommandSpec>>;
  readonly io: CliIo;
  readonly readOnly: boolean;
  readonly cwd: string;
  readonly version: string;
  /** Runs one command line in this process: `runCli`. */
  readonly run: (argv: readonly string[], io: CliIo) => Promise<number>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The envelope for a call that could not produce one (no JSON on its stdout, a missing directory). */
const failure = (command: string, code: string, message: string): Envelope => ({
  schema: 1,
  ok: false,
  command,
  warnings: [],
  error: { code, exitCode: 1, message },
});

/** The envelope a command wrote: stdout is one JSON object under `--json`. */
function envelopeIn(command: string, stdout: string): Envelope {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (isRecord(parsed) && parsed.schema === 1 && typeof parsed.ok === "boolean")
      return parsed as unknown as Envelope;
  } catch {
    // falls through to the failure below
  }
  return failure(command, "mcp-cli.no-envelope", "the command wrote no JSON envelope on stdout");
}

/** Runs `body` with stdout writes and console output sent to stderr; whatever happens, restores them. */
async function withStdoutIsolated<T>(body: () => Promise<T>): Promise<T> {
  const saved = {
    write: process.stdout.write,
    log: console.log,
    info: console.info,
    debug: console.debug,
  };
  const toStderr = (...args: unknown[]): void => {
    process.stderr.write(`${format(...args)}\n`);
  };
  process.stdout.write = ((chunk: string | Uint8Array): boolean =>
    process.stderr.write(chunk)) as typeof process.stdout.write;
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  try {
    return await body();
  } finally {
    process.stdout.write = saved.write;
    console.log = saved.log;
    console.info = saved.info;
    console.debug = saved.debug;
  }
}

/** `tools/call` of one tool: the result MCP returns, the command's envelope in it. */
async function callTool(
  options: McpServerOptions,
  entry: ToolEntry,
  args: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const problems = problemsOf(entry, args);
  if (problems.length > 0)
    throw new JsonRpcError(INVALID_PARAMS, `${entry.tool.name}: ${problems.join("; ")}`);
  const cwd = typeof args.cwd === "string" ? resolve(options.cwd, args.cwd) : options.cwd;
  const command = entry.words.join(" ");
  const envelope =
    existsSync(cwd) && statSync(cwd).isDirectory()
      ? await runIn(options, entry, args, cwd)
      : failure(command, "mcp-cli.cwd-not-found", `cwd ${cwd} is not a directory`);
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
    isError: !envelope.ok,
  };
}

async function runIn(
  options: McpServerOptions,
  entry: ToolEntry,
  args: Readonly<Record<string, unknown>>,
  cwd: string,
): Promise<Envelope> {
  let stdout = "";
  const stderr = options.io.stderr;
  const code = await withStdoutIsolated(() =>
    options.run(argvOf(entry, args), {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => stderr.write(text) },
      env: options.io.env,
      cwd,
      stdinIsTTY: false,
      ...(options.io.registerTypeScript === undefined
        ? {}
        : { registerTypeScript: options.io.registerTypeScript }),
      ...(options.io.supplyChain === undefined ? {} : { supplyChain: options.io.supplyChain }),
      ...(options.io.fetch === undefined ? {} : { fetch: options.io.fetch }),
    }),
  );
  return stdout.trim() === ""
    ? failure(
        entry.words.join(" "),
        "mcp-cli.no-envelope",
        `the command exited ${String(code)} and wrote no envelope`,
      )
    : envelopeIn(entry.words.join(" "), stdout);
}

/** The request handler of the MCP methods the server has. */
export function mcpHandlerOf(options: McpServerOptions): JsonRpcHandler {
  const entries = toolEntriesOf(options.commands, { readOnly: options.readOnly });
  const byName = new Map(entries.map((one) => [one.tool.name, one] as const));
  return (method, params) => {
    switch (method) {
      case "initialize": {
        const asked = isRecord(params) ? params.protocolVersion : undefined;
        return Promise.resolve({
          protocolVersion:
            typeof asked === "string" && PROTOCOL_VERSIONS.includes(asked)
              ? asked
              : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "agboss", version: options.version },
        });
      }
      case "ping":
        return Promise.resolve({});
      case "tools/list":
        return Promise.resolve({ tools: entries.map((one) => one.tool) });
      case "tools/call": {
        const name = isRecord(params) ? params.name : undefined;
        const args = isRecord(params) && params.arguments !== undefined ? params.arguments : {};
        const entry = typeof name === "string" ? byName.get(name) : undefined;
        if (entry === undefined)
          return Promise.reject(
            new JsonRpcError(INVALID_PARAMS, `unknown tool ${typeof name === "string" ? name : "?"}`),
          );
        if (!isRecord(args))
          return Promise.reject(new JsonRpcError(INVALID_PARAMS, "arguments is an object"));
        return callTool(options, entry, args);
      }
      default:
        // notifications (`notifications/initialized`, `notifications/cancelled`) are not answered, whatever they are
        return method.startsWith("notifications/")
          ? Promise.resolve(undefined)
          : Promise.reject(new JsonRpcError(METHOD_NOT_FOUND, `method not found: ${method}`));
    }
  };
}

/** Serves MCP on `io.stdin` / `io.stdout` until the input ends. */
export async function serveMcp(options: McpServerOptions, input: NodeJS.ReadableStream): Promise<void> {
  // the JSON-RPC stream is written through the writer taken here, before any command patches the process's stdout
  const write = options.io.stdout.write.bind(options.io.stdout);
  await serveJsonRpc({ input, write, handle: mcpHandlerOf(options) });
}
