import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  APPROVAL_NAMESPACE,
  batchPayloadOf,
  ChangeKind,
  genesisHashOf,
  registryRecordHash,
  lineOfBatch,
  publicKeyOfLine,
  SignerRole,
  textToSign,
} from "@agboss/core/internal";
import {
  requiredText,
  textOption,
  type CommandContext,
  type CommandOutcome,
  trustedEnvOf,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { policyExclusionsOf, policySurfaceOf } from "./project-policy.js";
import { appendRecord, requireHuman, signerOf } from "./signers-registry.js";
import { publicKeyTextOf, signWithSshKeygen } from "./ssh-sign.js";
import { saveLocalPin, trustPathsOf } from "./trust-store.js";

/** The ledger file an existing `gates.yaml` was signed into, or none when the project has no `gates.yaml`. */
function signPolicy(
  context: CommandContext,
  root: string,
  key: string,
  genesis: string,
): string | undefined {
  if (!["gates.yaml", "gates.yml"].some((name) => existsSync(join(root, name)))) return undefined;
  const policy = policySurfaceOf(root, {}, policyExclusionsOf(context, root));
  const signing = publicKeyOfLine(publicKeyTextOf(key));
  if (signing === undefined) return undefined;
  const payload = batchPayloadOf(genesis, signing.fingerprint, new Date().toISOString(), [
    {
      itemId: policy.itemId,
      itemKind: policy.kind,
      surfaceHash: policy.hash,
      parts: policy.parts,
      previous: [],
      changeKind: ChangeKind.Structural,
      reason: "signers init: the initial project policy",
    },
  ]);
  const signature = signWithSshKeygen(
    key,
    APPROVAL_NAMESPACE,
    textToSign(payload),
    trustedEnvOf(context.io),
  );
  const { ledger } = trustPathsOf(context, root);
  mkdirSync(dirname(ledger), { recursive: true });
  appendFileSync(ledger, `${lineOfBatch(payload, signature)}\n`);
  return ledger;
}

/** `agboss signers init --key <path> [--id <name>]`: the first approver; signs an existing `gates.yaml` so the gate is green on Day 1. */
export async function signersInitCommand(context: CommandContext): Promise<CommandOutcome> {
  const key = requiredText(context.values, "key");
  if (key === "")
    throw usageError(
      "signers init",
      "usage.missing-argument",
      "--key <path> names the approver's key (its .pub beside it)",
    );
  const root = context.io.cwd;
  const { signers: file } = trustPathsOf(context, root);
  if (existsSync(file))
    throw new CliError(
      "conflict",
      "signers.already-initialized",
      `${file} exists: a registry is appended to (signers add), never replaced — to start over, a person runs agboss signers reset`,
    );
  requireHuman(context, "signers init", `agboss signers init --key ${key}`);
  const id = textOption(context.values, "id") ?? "approver";
  const signer = signerOf(id, publicKeyTextOf(key), SignerRole.Approver);
  const written = appendRecord(context, "signers init", key, {
    op: "genesis",
    signer,
    timestamp: new Date().toISOString(),
  });
  const genesis = genesisHashOf(written.record);
  const pinFile = saveLocalPin(
    root,
    trustedEnvOf(context.io),
    genesis,
    0,
    registryRecordHash(written.record),
  );
  context.say(`registry → ${file}`);
  context.say(
    `pinned locally (${pinFile}); pin it in CI too: AGBOSS_SIGNERS_ROOT=${genesis} AGBOSS_SIGNERS_MINIMUM_SEQUENCE=0 AGBOSS_SIGNERS_HEAD=${registryRecordHash(written.record)}`,
  );
  context.warn(
    "with one approver nobody could sign the recovery of a lost key: add a second with `agboss signers add`",
  );
  // decision 68: an existing gates.yaml is signed at once, so `gate check` is green on Day 1
  const ledger = signPolicy(context, root, key, genesis);
  if (ledger !== undefined) context.say(`the project policy signed → ${ledger}`);
  return {
    result: { registryGenesisHash: genesis, signer: id },
    created: ledger === undefined ? [file] : [file, ledger],
  };
}
