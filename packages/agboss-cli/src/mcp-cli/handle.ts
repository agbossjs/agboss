import { resolve } from "node:path";
import { flagOption, requiredText, textOption, type CommandHandler } from "../cli/context.js";
import type { CommandSpec, LeafCommandSpec } from "../cli/command-spec.js";
import { COMMANDS } from "../cli/commands.js";
import { CliError } from "../cli/errors.js";
import { runCli } from "../cli/run-cli.js";
import { versionsAt } from "../cli/version.js";
import { remoteTargetOf, tellIgnoredRemote } from "../operator/remote-options.js";
import { millisecondsOf } from "../test/options.js";
import { freshRunOf } from "./fresh-run.js";
import { serveMcp } from "./server.js";

/** The most bytes of an envelope a call returns: far more than an agent reads. */
const MAX_OUTPUT = 16 * 1024 * 1024;

/** The commands that go to a control plane: the ones that take `--remote` and do not run locally. Any other acts on a project of this machine. */
function remoteCommandsOf(
  commands: Readonly<Record<string, CommandSpec>>,
): Readonly<Record<string, CommandSpec>> {
  const goesRemote = (spec: LeafCommandSpec): boolean =>
    spec.options.some((option) => option.name === "remote") && spec.executesLocally !== true;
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

const SERVE_A_REMOTE = ". Start the server with --remote <url> to serve a control plane";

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
  if (!isRemote) tellIgnoredRemote(context, "the calls act", SERVE_A_REMOTE);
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
