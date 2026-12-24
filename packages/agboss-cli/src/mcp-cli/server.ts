import { existsSync, statSync } from "node:fs";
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
import { confinedCwd, escapes, realRoot } from "./confine.js";
import { field, isRecord } from "./record.js";
import {
  argvOf,
  problemsOf,
  READ_ONLY_VCR,
  toolEntriesOf,
  type ToolEntry,
} from "./tool-schemas.js";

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

/** The envelope for a call that could not produce one (no JSON on its stdout, a missing directory). */
const failure = (command: string, code: string, message: string): Envelope => ({
  schema: 1,
  ok: false,
  command,
  warnings: [],
  error: { code, exitCode: 1, message },
});

/** Whether a value is an envelope: schema 1 and a verdict. */
const isEnvelope = (value: unknown): value is Envelope =>
  isRecord(value) && value.schema === 1 && typeof value.ok === "boolean";

/** The envelope a command wrote: stdout is one JSON object under `--json`. */
function envelopeIn(command: string, stdout: string): Envelope {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (isEnvelope(parsed)) return parsed;
  } catch {
    // falls through to the failure below
  }
  return failure(command, "mcp-cli.no-envelope", "the command wrote no JSON envelope on stdout");
}

/** The property of the process's stdout that every write goes through. */
const STDOUT_WRITE = "write";

/**
 * Runs `body` with every write to the process's stdout sent to stderr (`console.log` writes there too: Node's console
 * calls the stream's `write`); whatever happens, the original is put back.
 */
async function withStdoutIsolated<T>(body: () => Promise<T>): Promise<T> {
  const original: unknown = Reflect.get(process.stdout, STDOUT_WRITE);
  Reflect.set(process.stdout, STDOUT_WRITE, (chunk: string | Uint8Array): boolean =>
    process.stderr.write(chunk),
  );
  try {
    return await body();
  } finally {
    Reflect.set(process.stdout, STDOUT_WRITE, original);
  }
}

/** `tools/call` of one tool: the result MCP returns, the command's envelope in it. */
async function callTool(
  options: McpServerOptions,
  trusted: NodeJS.ProcessEnv,
  entry: ToolEntry,
  args: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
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
  const command = entry.words.join(" ");
  const envelope =
    existsSync(cwd) && statSync(cwd).isDirectory()
      ? await runIn(options, trusted, entry, args, { cwd, command })
      : failure(command, "mcp-cli.cwd-not-found", `cwd ${cwd} is not a directory`);
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
    isError: !envelope.ok,
  };
}

/** A fresh copy of the trusted environment; for a restricted command (a read-only server) the cassette mode is replay and no target is set. */
function callEnv(trusted: NodeJS.ProcessEnv, entry: ToolEntry): NodeJS.ProcessEnv {
  const env = { ...trusted };
  // a call never reaches a control plane by the server's environment: only by the `--remote` the server was started with
  delete env.AGBOSS_REMOTE_URL;
  delete env.AGBOSS_REMOTE_TOKEN;
  if (!entry.restricted) return env;
  env.AGBOSS_VCR_MODE = READ_ONLY_VCR;
  delete env.AGBOSS_VCR_TARGETS;
  return env;
}

async function runIn(
  options: McpServerOptions,
  trusted: NodeJS.ProcessEnv,
  entry: ToolEntry,
  args: Readonly<Record<string, unknown>>,
  at: { readonly cwd: string; readonly command: string },
): Promise<Envelope> {
  const { cwd, command } = at;
  let stdout = "";
  const stderr = options.io.stderr;
  const code = await withStdoutIsolated(() =>
    options.run(argvOf(entry, args), {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => stderr.write(text) },
      // a fresh copy per call: the project's .env a call loads is in no other call and never in the trusted env
      env: callEnv(trusted, entry),
      trustedEnv: callEnv(trusted, entry),
      cwd,
      stdinIsTTY: false,
      ...(options.io.registerTypeScript === undefined
        ? {}
        : { registerTypeScript: options.io.registerTypeScript }),
      ...(options.io.supplyChain === undefined ? {} : { supplyChain: options.io.supplyChain }),
      ...(options.io.fetch === undefined ? {} : { fetch: options.io.fetch }),
      ...(options.io.remote === undefined ? {} : { remote: options.io.remote }),
    }),
  );
  return stdout.trim() === ""
    ? failure(
        command,
        "mcp-cli.no-envelope",
        `the command exited ${String(code)} and wrote no envelope`,
      )
    : envelopeIn(command, stdout);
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
export function mcpHandlerOf(options: McpServerOptions): JsonRpcHandler {
  const entries = toolEntriesOf(options.commands, { readOnly: options.readOnly });
  // taken once, at startup: nothing a call does to its copies, or the process does later, reaches another call
  const trusted: NodeJS.ProcessEnv = { ...(options.io.trustedEnv ?? options.io.env) };
  const byName = new Map<unknown, ToolEntry>(entries.map((one) => [one.tool.name, one]));
  return async (method, params) => {
    if (method === "initialize") return initializeResult(params, options.version);
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: entries.map((one) => one.tool) };
    if (method === "tools/call") {
      const { entry, args } = callOf(params, byName);
      const result = await callTool(options, trusted, entry, args);
      return result;
    }
    // notifications (`notifications/initialized`, `notifications/cancelled`) are not answered, whatever they are
    if (method.startsWith("notifications/")) return undefined;
    throw new JsonRpcError(METHOD_NOT_FOUND, `method not found: ${method}`);
  };
}

/** Serves MCP on `io.stdin` / `io.stdout` until the input ends. */
export async function serveMcp(
  options: McpServerOptions,
  input: NodeJS.ReadableStream,
): Promise<void> {
  // the JSON-RPC stream is written through the writer taken here, before any command patches the process's stdout
  const write = options.io.stdout.write.bind(options.io.stdout);
  await serveJsonRpc({ input, write, handle: mcpHandlerOf(options) });
}
