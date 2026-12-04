import { publicKeyOfLine, cutoffDigestOf, SignerRole } from "@agboss/core/internal";
import {
  requiredText,
  textOption,
  type CommandContext,
  type CommandOutcome,
  trustedEnvOf,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { appendRecord, heldSigner, requireHuman, signerOf } from "./signers-registry.js";
import { publicKeyTextOf } from "./ssh-sign.js";
import { readTrust, saveLocalPin } from "./trust-store.js";

/**
 * `agboss signers add | retire | revoke | list | pin` (#1467, ADR-0038), beside `init` (`signers-init`):
 * every change of the registry is a record signed by an approver it already holds; the commands that sign
 * refuse where nobody can touch a hardware key.
 */

const ROLES: readonly string[] = Object.values(SignerRole);

const MISSING = "usage.missing-argument";

/** `agboss signers add --key <approver> --new-key <path> --id <name> [--role approver|custodian|attester]`. */
export async function signersAddCommand(context: CommandContext): Promise<CommandOutcome> {
  const key = requiredText(context.values, "key");
  const newKey = requiredText(context.values, "new-key");
  const id = requiredText(context.values, "id");
  const role = textOption(context.values, "role") ?? SignerRole.Approver;
  if (key === "" || newKey === "" || id === "" || !ROLES.includes(role))
    throw usageError(
      "signers add",
      MISSING,
      `--key <an approver's key> --new-key <the new key> --id <name> [--role ${ROLES.join("|")}]`,
    );
  requireHuman(
    context,
    "signers add",
    `agboss signers add --key ${key} --new-key ${newKey} --id ${id}`,
  );
  const signer = signerOf(id, publicKeyTextOf(newKey), role as SignerRole);
  const written = appendRecord(context, "signers add", key, {
    op: "add",
    signer,
    timestamp: new Date().toISOString(),
  });
  context.say(`${id} added as ${role} (record ${String(written.record.seq)}) → ${written.file}`);
  return { result: { added: id, role, seq: written.record.seq }, modified: [written.file] };
}

/** `agboss signers retire --key <approver> --id <name>`: a rotation; what the key signed stays valid, what it signs later is refused. */
export async function signersRetireCommand(context: CommandContext): Promise<CommandOutcome> {
  const key = requiredText(context.values, "key");
  const id = requiredText(context.values, "id");
  if (key === "" || id === "")
    throw usageError(
      "signers retire",
      MISSING,
      "--key <an approver's key> --id <name of the signer to retire>",
    );
  requireHuman(context, "signers retire", `agboss signers retire --key ${key} --id ${id}`);
  const who = heldSigner(context, id, "signers retire");
  const fingerprint = publicKeyOfLine(who.publicKey)?.fingerprint;
  // the cutoff names what the key signed that VERIFIES: a line anyone appended in its name is not in it
  const ledger = readTrust(context, context.io.cwd).ledger;
  const signed = (ledger?.batches ?? [])
    .filter((batch) => batch.signer === fingerprint)
    .map((batch) => batch.batchId);
  const written = appendRecord(context, "signers retire", key, {
    op: "retire",
    signer: who,
    ledgerCutoffDigest: cutoffDigestOf(signed),
    timestamp: new Date().toISOString(),
  });
  context.say(
    `${id} retired (record ${String(written.record.seq)}); ${String(signed.length)} approvals it signed stay valid`,
  );
  return { result: { retired: id, seq: written.record.seq }, modified: [written.file] };
}

const listOf = (context: CommandContext, name: string): string[] | undefined =>
  textOption(context.values, name)
    ?.split(",")
    .filter((one) => one !== "");

/** `agboss signers revoke --key <approver> --id <name> [--co-revoke <ids>] [--reaffirm <ids>]`: for a compromised key. */
export async function signersRevokeCommand(context: CommandContext): Promise<CommandOutcome> {
  const key = requiredText(context.values, "key");
  const id = requiredText(context.values, "id");
  if (key === "" || id === "")
    throw usageError(
      "signers revoke",
      MISSING,
      "--key <an approver's key> --id <name of the signer to revoke> [--co-revoke <ids>] [--reaffirm <ids>]",
    );
  requireHuman(context, "signers revoke", `agboss signers revoke --key ${key} --id ${id}`);
  const coRevoke = listOf(context, "co-revoke");
  const reaffirm = listOf(context, "reaffirm");
  const written = appendRecord(context, "signers revoke", key, {
    op: "revoke",
    signer: heldSigner(context, id, "signers revoke"),
    ...(coRevoke === undefined ? {} : { coRevoke }),
    ...(reaffirm === undefined ? {} : { reaffirm }),
    timestamp: new Date().toISOString(),
  });
  context.say(
    `${id} revoked (record ${String(written.record.seq)}): the approvals it signed that are still in force are stale until a live approver signs them again`,
  );
  return { result: { revoked: id, seq: written.record.seq }, modified: [written.file] };
}

/** `agboss signers list`: who may sign, and what the registry says about itself. */
export async function signersListCommand(context: CommandContext): Promise<CommandOutcome> {
  const state = readTrust(context, context.io.cwd);
  if (state.registry === undefined) {
    context.say("signing is not initialized (no signers.jsonl): agboss signers init --key <path>");
    return { result: { initialized: false, signers: [] } };
  }
  const signers = [...state.registry.signers.values()].map((one) => ({
    id: one.id,
    role: one.role,
    status: one.status,
    fingerprint: one.key.fingerprint,
    hardware: one.key.hardware,
  }));
  for (const one of signers)
    context.say(
      `${one.id}  ${one.role}  ${one.status}  ${one.fingerprint}${one.hardware ? "  (hardware key)" : ""}`,
    );
  for (const one of state.registry.findings) context.warn(one.message);
  return {
    result: {
      initialized: true,
      registryGenesisHash: state.registry.genesisHash,
      pin: state.pin.source,
      signers,
      findings: state.registry.findings,
    },
  };
}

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
  const last = registry.records.at(-1)?.seq ?? 0;
  context.say(`AGBOSS_SIGNERS_ROOT=${registry.genesisHash}`);
  context.say(`AGBOSS_SIGNERS_MINIMUM_SEQUENCE=${String(last)}`);
  if (context.values["save-local"] === true)
    context.say(
      `pinned locally → ${saveLocalPin(root, trustedEnvOf(context.io), registry.genesisHash, last)}`,
    );
  return { result: { registryGenesisHash: registry.genesisHash, minimumSequence: last } };
}
