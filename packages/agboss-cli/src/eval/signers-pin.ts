import { registryRecordHash } from "@agboss/core/internal";
import { trustedEnvOf, type CommandContext, type CommandOutcome } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { readTrust, saveLocalPin } from "./trust-store.js";

/** `agboss signers pin [--save-local]`: the first record's fingerprint and the sequence to pin outside the repository. */
export async function signersPinCommand(context: CommandContext): Promise<CommandOutcome> {
  const root = context.io.cwd;
  const registry = readTrust(context, root).registry;
  if (registry?.genesisHash === undefined)
    throw new CliError(
      "language",
      "eval.signing-not-initialized",
      "agboss signers pin: no registry to pin — agboss signers init --key <path>",
    );
  const broken = registry.findings.find((one) => one.severity === "error");
  if (broken !== undefined && context.values["save-local"] === true)
    throw new CliError(
      "language",
      "eval.registry-invalid",
      `agboss signers pin: the registry does not verify, so it is not pinned: ${broken.message}`,
    );
  const lastRecord = registry.records.at(-1);
  const last = lastRecord?.seq ?? 0;
  const head = lastRecord === undefined ? "" : registryRecordHash(lastRecord);
  context.say(`AGBOSS_SIGNERS_ROOT=${registry.genesisHash}`);
  context.say(`AGBOSS_SIGNERS_MINIMUM_SEQUENCE=${String(last)}`);
  context.say(`AGBOSS_SIGNERS_HEAD=${head}`);
  if (context.values["save-local"] === true)
    context.say(
      `pinned locally → ${saveLocalPin(root, trustedEnvOf(context.io), registry.genesisHash, last, head)}`,
    );
  return {
    result: { registryGenesisHash: registry.genesisHash, minimumSequence: last, minimumHead: head },
  };
}
