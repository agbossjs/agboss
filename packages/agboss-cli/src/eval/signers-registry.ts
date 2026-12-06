import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  genesisHashOf,
  nextRegistryPayload,
  publicKeyOfLine,
  registryPayloadOf,
  SIGNERS_NAMESPACE,
  verifyRegistry,
  type NewRegistryRecord,
  type RegistryRecord,
  type RegistrySigner,
  type SignerRole,
} from "@agboss/core/internal";
import { trustedEnvOf, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { humanTouchError } from "../cli/human-touch.js";
import { publicKeyTextOf, signWithSshKeygen } from "./ssh-sign.js";
import { readTrust, signingModeOf, trustPathsOf } from "./trust-store.js";

/**
 * What the `signers` commands share (#1467): the refusal where nobody can touch a hardware key, a signer
 * made of a key, and one signed record appended to `signers.jsonl` — the chain verified with the record in
 * it before anything is written.
 */

/** What an agent in a shell cannot do: touch a hardware key. */
export function requireHuman(context: CommandContext, command: string, next: string): void {
  if (readTrust(context, context.io.cwd).mode !== "hardware" || context.io.stdinIsTTY === true)
    return;
  throw humanTouchError(command, next);
}

/** A registry signer made of a public key line. */
export function signerOf(id: string, keyText: string, role: SignerRole): RegistrySigner {
  const key = publicKeyOfLine(keyText);
  if (key === undefined)
    throw usageError(
      "signers",
      "usage.option-value",
      `${id}: the key is not an Ed25519 or ECDSA P-256 key`,
    );
  return { id, publicKey: `${key.type} ${key.blob.toString("base64")}`, role, kind: "ssh-key" };
}

/** The registry signer `id` as the registry holds it. */
export function heldSigner(context: CommandContext, id: string, command: string): RegistrySigner {
  const found = readTrust(context, context.io.cwd).registry?.signers.get(id);
  if (found === undefined)
    throw usageError(command, "usage.option-value", `no signer named "${id}" in the registry`);
  return {
    id,
    publicKey: `${found.key.type} ${found.key.blob.toString("base64")}`,
    role: found.role,
    kind: "ssh-key",
  };
}

/** The records already in the registry file, verified; none when there is no file. */
function recordsOf(context: CommandContext): readonly RegistryRecord[] {
  const trust = readTrust(context, context.io.cwd);
  return trust.registryText === undefined
    ? []
    : verifyRegistry(trust.registryText, {}, trust.mode).records;
}

/** Signs and appends one record (or starts a fresh chain when `replace` is true); the chain is verified with the record in it before anything is written. */
export function appendRecord(
  context: CommandContext,
  command: string,
  signerKey: string,
  next: NewRegistryRecord,
  options: { readonly replace?: boolean } = {},
): { readonly record: RegistryRecord; readonly file: string } {
  const { signers: file } = trustPathsOf(context, context.io.cwd);
  const before = options.replace === true ? [] : recordsOf(context);
  const signing = publicKeyOfLine(publicKeyTextOf(signerKey));
  if (signing === undefined)
    throw usageError(
      command,
      "usage.option-value",
      "the signing key is not an Ed25519 or ECDSA P-256 key",
    );
  const first = before[0];
  const payload = nextRegistryPayload(
    before.at(-1),
    first === undefined ? undefined : genesisHashOf(first),
    next,
    signing.fingerprint,
  );
  const record: RegistryRecord = {
    ...payload,
    signature: signWithSshKeygen(
      signerKey,
      SIGNERS_NAMESPACE,
      registryPayloadOf(payload),
      trustedEnvOf(context.io),
    ),
  };
  const text = `${[...before, record].map((one) => JSON.stringify(one)).join("\n")}\n`;
  const mode =
    options.replace === true
      ? signingModeOf(context.io.cwd)
      : readTrust(context, context.io.cwd).mode;
  const after = verifyRegistry(text, {}, mode);
  const broken = after.findings.filter((one) => one.severity === "error");
  if (broken.length > 0)
    throw new CliError(
      "usage",
      "usage.signing-rejected",
      `agboss ${command}: the record does not verify (${broken.map((one) => one.message).join("; ")}) — nothing was written`,
    );
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return { record, file };
}
