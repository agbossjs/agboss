import type { CommandHandler } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { signersInitCommand, signersResetCommand } from "./signers-init.js";
import { signersPinCommand } from "./signers-pin.js";
import {
  signersAddCommand,
  signersListCommand,
  signersRequireHardwareCommand,
  signersRetireCommand,
  signersRevokeCommand,
} from "./signers-cli.js";

/** `agboss signers <subcommand>`: the one the CLI parsed, first of the positionals (a name no table holds, `constructor` included, is none). */
export const handle: CommandHandler = async (context) => {
  const [subcommand] = context.positionals;
  const commands = new Map<string, CommandHandler>([
    ["init", signersInitCommand],
    ["reset", signersResetCommand],
    ["add", signersAddCommand],
    ["retire", signersRetireCommand],
    ["revoke", signersRevokeCommand],
    ["require-hardware", signersRequireHardwareCommand],
    ["list", signersListCommand],
    ["pin", signersPinCommand],
  ]);
  const run = commands.get(String(subcommand));
  if (run === undefined)
    throw usageError(
      "signers",
      "usage.missing-argument",
      "expected agboss signers init | reset | add | retire | revoke | require-hardware | list | pin",
    );
  return run(context);
};
