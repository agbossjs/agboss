import { createHash, sign as nodeSign, verify as nodeVerify, type KeyObject } from "node:crypto";
import {
  ECDSA,
  ED25519,
  Reader,
  SK_ED25519,
  applicationOf,
  nodeKeyOf,
  publicKeyOfBlob,
  sha256,
  uint32,
  wireString,
  type SshPublicKey,
} from "./ssh-key.js";

/**
 * SSH signatures (SSHSIG v1, PROTOCOL.sshsig of OpenSSH) in pure TypeScript on `node:crypto` (#1467,
 * ADR-0038): verification never shells out to `ssh-keygen` — it is missing in slim, Alpine and distroless
 * images and on older Windows — and a signature made today verifies in five years. The FIDO2 `sk-` forms
 * carry the authenticator's flags, whose user-presence bit a hardware-key policy asserts. Only signing a
 * person's record calls `ssh-keygen` (the CLI's `ssh-sign`).
 */

const MAGIC = "SSHSIG";

/** Why a signature does not verify; a stable word, never a value. */
export enum SshsigFailure {
  Malformed = "malformed",
  Namespace = "namespace",
  Key = "key",
  Signature = "signature",
  UserPresence = "user-presence",
  Hash = "hash",
}

/** The outcome of a verification. */
export type SshsigResult =
  | { readonly ok: true; readonly key: SshPublicKey; readonly userPresent: boolean }
  | { readonly ok: false; readonly reason: SshsigFailure };

const PEM = /-----BEGIN SSH SIGNATURE-----([\s\S]*?)-----END SSH SIGNATURE-----/;

/** The blob of an armored signature; undefined when it is not one. */
export function blobOfArmor(armored: string): Buffer | undefined {
  const body = PEM.exec(armored)?.[1];
  return body === undefined ? undefined : Buffer.from(body.replace(/\s+/g, ""), "base64");
}

/** An armored signature of a blob, the way `ssh-keygen -Y sign` writes it. */
export function armorOfBlob(blob: Buffer): string {
  const lines = blob.toString("base64").match(/.{1,70}/g) ?? [];
  return `-----BEGIN SSH SIGNATURE-----\n${lines.join("\n")}\n-----END SSH SIGNATURE-----\n`;
}

type HashName = "sha256" | "sha512";

/** The data an SSHSIG signs: the magic, the namespace and the hash of the message. */
export function signedDataOf(namespace: string, hashName: HashName, message: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(MAGIC),
    wireString(namespace),
    wireString(""),
    wireString(hashName),
    wireString(createHash(hashName).update(message).digest()),
  ]);
}

/** An mpint of the SSH wire format back to a fixed-width unsigned integer. */
const unsigned32 = (mpint: Buffer): Buffer => {
  let bytes = mpint;
  while (bytes.length > 32 && bytes[0] === 0) bytes = bytes.subarray(1);
  if (bytes.length > 32) throw new RangeError("mpint");
  return Buffer.concat([Buffer.alloc(32 - bytes.length), bytes]);
};

/** An ECDSA signature blob (`mpint r, mpint s`) as the fixed 64 bytes `node:crypto` reads. */
function ecdsaOf(body: Buffer): Buffer {
  const reader = new Reader(body);
  const r = unsigned32(reader.string());
  const s = unsigned32(reader.string());
  if (!reader.done) throw new RangeError("ecdsa");
  return Buffer.concat([r, s]);
}

/** What a verification asserts besides the signature. */
export interface VerifyOptions {
  /** The namespace the signature must be made in (`agboss.approval.v1`, …). */
  readonly namespace: string;
  /** Require the FIDO2 user-presence bit (a hardware-key policy); a software key then fails. */
  readonly requireUserPresence?: boolean;
}

/** An SSHSIG blob taken apart. */
interface Parsed {
  readonly key: SshPublicKey | undefined;
  readonly namespace: string;
  readonly hashName: string;
  readonly signature: Buffer;
}

function parseBlob(blob: Buffer): Parsed | undefined {
  const reader = new Reader(blob);
  if (reader.take(6).toString() !== MAGIC || reader.uint32() !== 1) return undefined;
  const key = publicKeyOfBlob(reader.string());
  const namespace = reader.string().toString("utf8");
  reader.string();
  const hashName = reader.string().toString("utf8");
  const signature = reader.string();
  return reader.done ? { key, namespace, hashName, signature } : undefined;
}

const isHash = (name: string): name is HashName => name === "sha256" || name === "sha512";
const fail = (reason: SshsigFailure): SshsigResult => ({ ok: false, reason });

/** Verifies an armored SSH signature of `message`; never throws. */
export function verifySshsig(
  armored: string,
  message: Buffer | string,
  options: VerifyOptions,
): SshsigResult {
  try {
    const blob = blobOfArmor(armored);
    const parsed = blob === undefined ? undefined : parseBlob(blob);
    if (parsed === undefined) return fail(SshsigFailure.Malformed);
    if (parsed.key === undefined) return fail(SshsigFailure.Key);
    if (parsed.namespace !== options.namespace) return fail(SshsigFailure.Namespace);
    if (!isHash(parsed.hashName)) return fail(SshsigFailure.Hash);
    const bytes = typeof message === "string" ? Buffer.from(message, "utf8") : message;
    const data = signedDataOf(parsed.namespace, parsed.hashName, bytes);
    return checkSignature(parsed.key, parsed.signature, data, options.requireUserPresence === true);
  } catch {
    return fail(SshsigFailure.Malformed);
  }
}

/** Whether `body` signs `data` under `key`: Ed25519 plain, ECDSA P-256 over SHA-256. */
function signsData(key: SshPublicKey, body: Buffer, data: Buffer): boolean {
  const publicKey = nodeKeyOf(key);
  const isEd = key.type === ED25519 || key.type === SK_ED25519;
  return isEd
    ? nodeVerify(null, data, publicKey, body)
    : nodeVerify("sha256", data, { key: publicKey, dsaEncoding: "ieee-p1363" }, ecdsaOf(body));
}

function checkSignature(
  key: SshPublicKey,
  signature: Buffer,
  data: Buffer,
  requireUserPresence: boolean,
): SshsigResult {
  const reader = new Reader(signature);
  if (reader.string().toString("utf8") !== key.type) return fail(SshsigFailure.Signature);
  const body = reader.string();
  if (!key.hardware) {
    if (!reader.done) return fail(SshsigFailure.Malformed);
    return signsData(key, body, data)
      ? { ok: true, key, userPresent: false }
      : fail(SshsigFailure.Signature);
  }
  const flags = reader.byte();
  const counter = reader.uint32();
  if (!reader.done) return fail(SshsigFailure.Malformed);
  // the authenticator signed its own data: sha256(application) | flags | counter | sha256(SSHSIG data)
  const authenticated = Buffer.concat([
    sha256(applicationOf(key)),
    Buffer.from([flags]),
    uint32(counter),
    sha256(data),
  ]);
  if (!signsData(key, body, authenticated)) return fail(SshsigFailure.Signature);
  const userPresent = (flags & 0x01) !== 0;
  return requireUserPresence && !userPresent
    ? fail(SshsigFailure.UserPresence)
    : { ok: true, key, userPresent };
}

function ecdsaWire(raw: Buffer): Buffer {
  const mpint = (half: Buffer): Buffer => {
    let bytes = half;
    while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.subarray(1);
    return wireString(
      Buffer.concat([
        bytes[0] !== undefined && bytes[0] >= 0x80 ? Buffer.from([0]) : Buffer.alloc(0),
        bytes,
      ]),
    );
  };
  return Buffer.concat([mpint(raw.subarray(0, 32)), mpint(raw.subarray(32))]);
}

/**
 * Signs `message` with a key held as a `KeyObject` — an Ed25519 or ECDSA P-256 software key, in pure
 * `node:crypto`: CI's attester and the tests use it; a person's hardware key signs through `ssh-keygen`.
 */
export function signSshsig(
  privateKey: KeyObject,
  publicKey: SshPublicKey,
  message: Buffer | string,
  namespace: string,
): string {
  if (publicKey.hardware)
    throw new TypeError("signSshsig: a hardware key signs through ssh-keygen");
  const bytes = typeof message === "string" ? Buffer.from(message, "utf8") : message;
  const data = signedDataOf(namespace, "sha512", bytes);
  const isEd = publicKey.type === ED25519;
  const wire = isEd
    ? nodeSign(null, data, privateKey)
    : ecdsaWire(nodeSign("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" }));
  const blob = Buffer.concat([
    Buffer.from(MAGIC),
    uint32(1),
    wireString(publicKey.blob),
    wireString(namespace),
    wireString(""),
    wireString("sha512"),
    wireString(Buffer.concat([wireString(isEd ? ED25519 : ECDSA), wireString(wire)])),
  ]);
  return armorOfBlob(blob);
}
