import { existsSync, statSync } from "node:fs";
import type { CommandSpec } from "../cli/command-spec.js";
import type { CliIo } from "../cli/context.js";
import type { Envelope } from "../cli/envelope.js";
import { environmentOf, namedIn, projectFolderOf } from "./call-env.js";
import type { CallQueue } from "./call-queue.js";
import { realRoot } from "./confine.js";
import { CallFailure } from "./fresh-run.js";
import { failure } from "./failed-envelope.js";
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
  /** The variables no call is given, besides `AGBOSS_REMOTE_URL` and its token: the one `--token-env` names. */
  readonly secretVariables: readonly string[];
  /** How long a running call has to end once the client has closed the input. */
  readonly inputGraceMs: number;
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
  /** The withheld variables the server's stderr has named already. */
  readonly told: Set<string>;
}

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

/** A fresh copy of the trusted environment; for a restricted command (a read-only server) the cassette mode is replay, no snapshot is written, no target is set and no fuzz or chaos suite is switched on. */
function callEnv({ trusted, options }: Serving, entry: ToolEntry): NodeJS.ProcessEnv {
  // a call never reaches a control plane by the server's environment, only by the `--remote` the server was started with
  const held = new Set(["AGBOSS_REMOTE_URL", "AGBOSS_REMOTE_TOKEN", ...options.secretVariables]);
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(trusted).filter(([name]) => !held.has(name)),
  );
  if (!entry.restricted) return env;
  env.AGBOSS_VCR_MODE = READ_ONLY_VCR;
  // under CI the project's runner writes no snapshot that is missing
  env.CI = "1";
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
  ioOf: () => CliIo,
  signal: AbortSignal,
): Promise<number> {
  if (entry.inServer)
    return queues.server.run(true, signal, () =>
      withStdoutIsolated(() => options.run(argv, ioOf(), signal)),
    );
  return queues.fresh.run(entry.spec.mutates !== "read-only", signal, () =>
    options.runFresh(argv, ioOf(), signal),
  );
}

/** Names on the server's stderr, once each, the variables a call does not get: a provider's "401" names none. */
function tellWithheld({ options, told }: Serving, withheld: readonly string[]): void {
  const names = withheld.filter((name) => !told.has(name));
  if (names.length === 0) return;
  names.forEach((name) => told.add(name));
  options.io.stderr.write(
    `agboss mcp-cli: held back from the calls, since no file of the project names them (name one in .env.example to pass it on): ${names.join(", ")}\n`,
  );
}

/** The environment of a call, taken when it begins: a call before it may have changed what the project names. */
function environmentFor(serving: Serving, entry: ToolEntry, cwd: string) {
  const given = callEnv(serving, entry);
  if (entry.inServer) return { env: given, withheld: [] };
  const folder = projectFolderOf(realRoot(cwd), realRoot(serving.options.cwd));
  const found = environmentOf(given, entry, folder);
  tellWithheld(serving, found.withheld);
  return found;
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
  let stdout = "";
  // Stryker disable next-line ArrayDeclaration: equivalent: ioOf always assigns withheld before turnOf resolves and withheldWarnings reads it
  let withheld: readonly string[] = [];
  const ioOf = (): CliIo => {
    const given = environmentFor(serving, entry, cwd);
    withheld = given.withheld;
    return {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => io.stderr.write(text) },
      // a fresh copy per call: the project's .env a call loads is in no other call and never in the trusted env
      env: given.env,
      trustedEnv: { ...given.env },
      cwd,
      stdinIsTTY: false,
      ...(io.registerTypeScript === undefined ? {} : { registerTypeScript: io.registerTypeScript }),
      ...(io.supplyChain === undefined ? {} : { supplyChain: io.supplyChain }),
      ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
      ...(io.remote === undefined ? {} : { remote: io.remote }),
    };
  };
  try {
    const code = await turnOf(serving, entry, argvOf(entry, args), ioOf, signal);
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
