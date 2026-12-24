import { resolve } from "node:path";
import {
  flagOption,
  requiredText,
  textOption,
  trustedEnvOf,
  type CommandContext,
  type CommandHandler,
} from "../cli/context.js";
import type { CommandSpec } from "../cli/command-spec.js";
import { COMMANDS } from "../cli/commands.js";
import { CliError } from "../cli/errors.js";
import { runCli } from "../cli/run-cli.js";
import { versionsAt } from "../cli/version.js";
import { remoteTargetOf } from "../operator/remote-options.js";
import { millisecondsOf } from "../test/options.js";
import { freshRunOf } from "./fresh-run.js";
import { serveMcp } from "./server.js";

/** The most bytes of an envelope a call returns: far more than an agent reads. */
const MAX_OUTPUT = 16 * 1024 * 1024;

/** The commands that go to a control plane: the ones that take `--remote`. Any other acts on a project of this machine. */
function remoteCommandsOf(
  commands: Readonly<Record<string, CommandSpec>>,
): Readonly<Record<string, CommandSpec>> {
  const goesRemote = (spec: CommandSpec): boolean =>
    spec.options.some((option) => option.name === "remote");
  return Object.fromEntries(
    Object.entries(commands).flatMap(([name, spec]): [string, CommandSpec][] => {
      if (spec.subcommands === undefined) return goesRemote(spec) ? [[name, spec]] : [];
      const leaves = Object.entries(spec.subcommands).filter(([, leaf]) => goesRemote(leaf));
      return leaves.length === 0
        ? []
        : [[name, { ...spec, subcommands: Object.fromEntries(leaves) }]];
    }),
  );
}

/** `AGBOSS_REMOTE_URL` sends every other command to a control plane, and this server to none: whoever set it is told. */
function tellIgnoredRemote({ io }: CommandContext): void {
  if ((trustedEnvOf(io).AGBOSS_REMOTE_URL ?? "") === "") return;
  io.stderr.write(
    "agboss mcp-cli: AGBOSS_REMOTE_URL is set and ignored: the calls act on this project's own application. Start the server with --remote <url> to serve a control plane\n",
  );
}

/**
 * `agboss mcp-cli [--cwd <dir>] [--remote <url>] [--read-only]` (#1625): serves the commands as MCP tools on stdio
 * until stdin closes. With `--remote` (#1626) they are the operator commands, all against that control plane: the URL and the
 * token are read once, here, and are no call's to say. The envelope of this command is never written (stdout is the protocol's alone): `--json` changes nothing.
 */
export const handle: CommandHandler = async (context) => {
  const isRemote = textOption(context.values, "remote") !== undefined;
  const remote = isRemote ? { remote: await remoteTargetOf(context) } : {};
  const { stdin } = context.io;
  if (stdin === undefined)
    throw new CliError("usage", "mcp-cli.no-stdin", "mcp-cli has no stdin to read requests from");
  if (!isRemote) tellIgnoredRemote(context);
  const tokenVariable = textOption(context.values, "token-env");
  const ms = (option: string): number =>
    millisecondsOf("mcp-cli", option, requiredText(context.values, option));
  const given = textOption(context.values, "cwd");
  const cwd = resolve(context.io.cwd, ...(given === undefined ? [] : [given]));
  const readOnly = flagOption(context.values, "read-only");
  await serveMcp(
    {
      commands: isRemote ? remoteCommandsOf(COMMANDS) : COMMANDS,
      io: { ...context.io, ...remote },
      readOnly,
      cwd,
      version: versionsAt(cwd).cliVersion,
      run: runCli,
      runFresh: freshRunOf({
        readOnly,
        isRemote,
        timeoutMs: ms("call-timeout"),
        maxOutput: MAX_OUTPUT,
        graceMs: ms("stop-grace"),
        drainMs: ms("drain"),
      }),
      secretVariables: tokenVariable === undefined ? [] : [tokenVariable],
      inputGraceMs: ms("input-grace"),
    },
    stdin,
  );
  return {};
};
