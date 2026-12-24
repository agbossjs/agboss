import { resolve } from "node:path";
import { flagOption, textOption, type CommandHandler } from "../cli/context.js";
import type { CommandSpec } from "../cli/command-spec.js";
import { COMMANDS } from "../cli/commands.js";
import { CliError } from "../cli/errors.js";
import { runCli } from "../cli/run-cli.js";
import { versionsAt } from "../cli/version.js";
import { remoteTargetOf } from "../operator/remote-options.js";
import { serveMcp } from "./server.js";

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
  const given = textOption(context.values, "cwd");
  const cwd = resolve(context.io.cwd, ...(given === undefined ? [] : [given]));
  await serveMcp(
    {
      commands: isRemote ? remoteCommandsOf(COMMANDS) : COMMANDS,
      io: { ...context.io, ...remote },
      readOnly: flagOption(context.values, "read-only"),
      cwd,
      version: versionsAt(cwd).cliVersion,
      run: runCli,
    },
    stdin,
  );
  return {};
};
