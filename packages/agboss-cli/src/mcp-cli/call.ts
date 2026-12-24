import { existsSync, statSync } from "node:fs";
import type { CommandSpec } from "../cli/command-spec.js";
import type { CliIo } from "../cli/context.js";
import type { Envelope } from "../cli/envelope.js";
import { environmentOf, namedIn, projectFolderOf } from "./call-env.js";
import type { CallQueue } from "./call-queue.js";
import { CallFailure } from "./fresh-run.js";
import { isRecord } from "./record.js";
import { withStdoutIsolated } from "./stdout-isolated.js";
import { argvOf, READ_ONLY_VCR, type ToolEntry } from "./tool-schemas.js";

/** One tool call of the MCP server (#1625): where its command runs, what it is given and the envelope that comes back. */

export interface McpServerOptions {
  readonly commands: Readonly<Record<string, CommandSpec>>;
  readonly io: CliIo;
  readonly readOnly: boolean;
  readonly cwd: string;
  readonly version: string;
  /** Runs one command line in this process: `runCli`. */
  readonly run: RunCommand;
  /** Runs one in a process of its own, which ends when the signal is aborted: `freshRunOf`. */
  readonly runFresh: RunCommand;
}

export type RunCommand = (
  argv: readonly string[],
  io: CliIo,
  signal: AbortSignal,
) => Promise<number>;

/** How many processes of calls run at once: each holds an application, a compiler and their memory. */
export const PROCESSES = 4;

/** What the calls of one server share. */
export interface Serving {
  readonly options: McpServerOptions;
  readonly trusted: NodeJS.ProcessEnv;
  readonly queues: { readonly server: CallQueue; readonly fresh: CallQueue };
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

/** A fresh copy of the trusted environment; for a restricted command (a read-only server) the cassette mode is replay, no target is set and no fuzz or chaos suite is switched on. */
function callEnv(trusted: NodeJS.ProcessEnv, entry: ToolEntry): NodeJS.ProcessEnv {
  const env = { ...trusted };
  if (!entry.restricted) return env;
  env.AGBOSS_VCR_MODE = READ_ONLY_VCR;
  delete env.AGBOSS_VCR_TARGETS;
  // the project's own suites read these: what the call is refused, the server's environment does not switch on either
  delete env.AGBOSS_FUZZ;
  delete env.AGBOSS_CHAOS;
  return env;
}

/** Runs the call where its tool runs, when its turn comes: what it wrote and its exit code. */
function turnOf(
  { options, queues }: Serving,
  entry: ToolEntry,
  argv: readonly string[],
  io: CliIo,
  signal: AbortSignal,
): Promise<number> {
  if (entry.inServer)
    return queues.server.run(true, signal, () =>
      withStdoutIsolated(() => options.run(argv, io, signal)),
    );
  return queues.fresh.run(entry.spec.mutates !== "read-only", signal, () =>
    options.runFresh(argv, io, signal),
  );
}

/** The variables withheld from the call that its failure names: why it failed, and what to do. */
function withheldWarnings(envelope: Envelope, withheld: readonly string[]): Envelope {
  const named = new Set(namedIn(JSON.stringify(envelope.error ?? ""), withheld));
  if (named.size === 0) return envelope;
  const warnings = [...named].map(
    (name) =>
      `${name} is set for the server and was not passed on: no file of the project names it. Name it in .env.example`,
  );
  return { ...envelope, warnings: [...envelope.warnings, ...warnings] };
}

/** Runs the tool's command in `cwd` and returns its envelope, or the one that says why there is none. */
export async function envelopeOfCall(
  serving: Serving,
  entry: ToolEntry,
  args: Readonly<Record<string, unknown>>,
  cwd: string,
  signal: AbortSignal,
): Promise<Envelope> {
  const command = entry.words.join(" ");
  if (!existsSync(cwd) || !statSync(cwd).isDirectory())
    return failure(command, "mcp-cli.cwd-not-found", `cwd ${cwd} is not a directory`);
  const { io } = serving.options;
  const given = callEnv(serving.trusted, entry);
  const { env, withheld } = entry.inServer
    ? { env: given, withheld: [] }
    : environmentOf(given, entry, projectFolderOf(cwd));
  let stdout = "";
  try {
    const call: CliIo = {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => io.stderr.write(text) },
      // a fresh copy per call: the project's .env a call loads is in no other call and never in the trusted env
      env,
      trustedEnv: { ...env },
      cwd,
      stdinIsTTY: false,
      ...(io.registerTypeScript === undefined ? {} : { registerTypeScript: io.registerTypeScript }),
      ...(io.supplyChain === undefined ? {} : { supplyChain: io.supplyChain }),
      ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
    };
    const code = await turnOf(serving, entry, argvOf(entry, args), call, signal);
    if (stdout.trim() === "")
      return failure(
        command,
        "mcp-cli.no-envelope",
        `the command exited ${String(code)} and wrote no envelope`,
      );
    return withheldWarnings(envelopeIn(command, stdout), withheld);
  } catch (error) {
    if (error instanceof CallFailure) return failure(command, error.code, error.message);
    throw error;
  }
}
