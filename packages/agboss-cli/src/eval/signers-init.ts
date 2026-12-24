import { appendFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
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
import { commandLineOf } from "../cli/command-line.js";
import {
  flagOption,
  requiredText,
  textOption,
  type CommandContext,
  type CommandOutcome,
  trustedEnvOf,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { policySurfaceOf } from "./project-policy.js";
import { appendRecord, requireHuman, signerOf } from "./signers-registry.js";
import { publicKeyTextOf, signWithSshKeygen } from "./ssh-sign.js";
import { saveLocalPin, trustPathsOf } from "./trust-store.js";

/** The ledger file an existing `gates.yaml` was signed into, or none when the project has no `gates.yaml`. */
function signPolicy(
  context: CommandContext,
  root: string,
  key: string,
  genesis: string,
  command: string,
): string | undefined {
  if (!["gates.yaml", "gates.yml"].some((name) => existsSync(join(root, name)))) return undefined;
  const policy = policySurfaceOf(root, {});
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
      reason: `${command}: the initial project policy`,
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

/** `--key <path>` for `signers init` and `signers reset`, or a usage error naming it. */
function requireKey(context: CommandContext, command: string): string {
  const key = requiredText(context.values, "key");
  if (key === "")
    throw usageError(
      command,
      "usage.missing-argument",
      "--key <path> names the approver's key (its .pub beside it)",
    );
  return key;
}

/** `agboss signers init --key <path> [--id <name>]`: the first approver; signs an existing `gates.yaml` so the gate is green on Day 1. */
export async function signersInitCommand(context: CommandContext): Promise<CommandOutcome> {
  const key = requireKey(context, "signers init");
  const root = context.io.cwd;
  const { signers: file } = trustPathsOf(context, root);
  if (existsSync(file))
    throw new CliError(
      "conflict",
      "signers.already-initialized",
      `${file} exists: a registry is appended to (signers add), never replaced — to start over, a person runs agboss signers reset`,
    );
  requireHuman(context, "signers init", commandLineOf("signers init", [["key", key]]));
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
    `pinned locally (${pinFile}); pin it in CI too: AGBOSS_SIGNERS_ROOT=${genesis} AGBOSS_SIGNERS_CHECKPOINT=0:${registryRecordHash(written.record)}`,
  );
  context.warn(
    "with one approver nobody could sign the recovery of a lost key: add a second with `agboss signers add`",
  );
  // decision 68: an existing gates.yaml is signed at once, so `gate check` is green on Day 1
  const ledger = signPolicy(context, root, key, genesis, "signers init");
  if (ledger !== undefined) context.say(`the project policy signed → ${ledger}`);
  return {
    result: { registryGenesisHash: genesis, signer: id },
    created: ledger === undefined ? [file] : [file, ledger],
  };
}

/** Replacing an existing registry or approval ledger needs an explicit `--yes`. */
function assertResetConfirmed(context: CommandContext, key: string, hasExisting: boolean): void {
  if (!hasExisting || flagOption(context.values, "yes")) return;
  throw usageError(
    "signers reset",
    "usage.confirmation-required",
    "agboss signers reset replaces the signers registry and clears the approval ledger: pass --yes to confirm",
    {
      hint: "pass --yes to replace signers.jsonl and clear eval/approvals.jsonl",
      nextCommand: commandLineOf("signers reset", [
        ["key", key],
        ["yes", true],
      ]),
      humanActionRequired: true,
    },
  );
}

/** `agboss signers reset --key <path> [--id <name>] [--yes]`: starts over with a fresh genesis, clears the ledger, re-signs gates.yaml and overwrites the local pin. */
export async function signersResetCommand(context: CommandContext): Promise<CommandOutcome> {
  const key = requireKey(context, "signers reset");
  requireHuman(
    context,
    "signers reset",
    commandLineOf("signers reset", [
      ["key", key],
      ["yes", true],
    ]),
  );
  const root = context.io.cwd;
  const { signers: file, ledger } = trustPathsOf(context, root);
  const hadLedger = existsSync(ledger);
  assertResetConfirmed(context, key, existsSync(file) || hadLedger);
  const id = textOption(context.values, "id") ?? "approver";
  const signer = signerOf(id, publicKeyTextOf(key), SignerRole.Approver);
  const written = appendRecord(
    context,
    "signers reset",
    key,
    { op: "genesis", signer, timestamp: new Date().toISOString() },
    { replace: true },
  );
  rmSync(ledger, { force: true });
  const genesis = genesisHashOf(written.record);
  const head = registryRecordHash(written.record);
  const pinFile = saveLocalPin(root, trustedEnvOf(context.io), genesis, 0, head, { force: true });
  context.say(`registry reset → ${file}`);
  if (hadLedger) context.say(`approval ledger cleared → ${ledger}`);
  context.say(
    `pinned locally (${pinFile}); update the pin in CI too: AGBOSS_SIGNERS_ROOT=${genesis} AGBOSS_SIGNERS_CHECKPOINT=0:${head}`,
  );
  context.warn(
    "with one approver nobody could sign the recovery of a lost key: add a second with `agboss signers add`",
  );
  context.warn(
    "previous approvals were cleared: re-approve your eval suites with `agboss eval approve`",
  );
  const signedLedger = signPolicy(context, root, key, genesis, "signers reset");
  if (signedLedger !== undefined) context.say(`the project policy signed → ${signedLedger}`);
  return {
    result: {
      registryGenesisHash: genesis,
      minimumSequence: 0,
      minimumHead: head,
      signer: id,
      clearedLedger: hadLedger,
    },
    modified: signedLedger === undefined ? [file] : [file, signedLedger],
  };
}
