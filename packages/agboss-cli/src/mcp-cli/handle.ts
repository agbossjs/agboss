import { resolve } from "node:path";
import { flagOption, textOption, type CommandHandler } from "../cli/context.js";
import { COMMANDS } from "../cli/commands.js";
import { CliError } from "../cli/errors.js";
import { runCli } from "../cli/run-cli.js";
import { versionsAt } from "../cli/version.js";
import { serveMcp } from "./server.js";

/**
 * `agboss mcp-cli [--cwd <dir>] [--remote <url>] [--read-only]` (#1625): serves the commands as MCP tools on stdio
 * until stdin closes. The envelope of this command is never written (stdout is the protocol's alone): `--json` changes nothing.
 */
export const handle: CommandHandler = async (context) => {
  if (textOption(context.values, "remote") !== undefined)
    throw new CliError(
      "usage",
      "mcp-cli.remote-unavailable",
      "--remote needs the authenticated control plane (#1626), which this build does not have",
      { hint: "run mcp-cli on the project's own machine, without --remote" },
    );
  const { stdin } = context.io;
  if (stdin === undefined)
    throw new CliError("usage", "mcp-cli.no-stdin", "mcp-cli has no stdin to read requests from");
  const given = textOption(context.values, "cwd");
  const cwd = resolve(context.io.cwd, ...(given === undefined ? [] : [given]));
  await serveMcp(
    {
      commands: COMMANDS,
      io: context.io,
      readOnly: flagOption(context.values, "read-only"),
      cwd,
      version: versionsAt(cwd).cliVersion,
      run: runCli,
    },
    stdin,
  );
  return {};
};
