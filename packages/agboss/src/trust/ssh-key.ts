import { createHash, createPublicKey, type KeyObject } from "node:crypto";

/**
 * SSH public keys and the wire format around them (#1467): the key types this verifier accepts —
 * Ed25519, ECDSA P-256 and the FIDO2 `sk-` forms of both — read from an OpenSSH line or a wire blob, and
 * the small readers and writers the signature format is made of. Pure TypeScript on `node:crypto`.
 */

export const ED25519 = "ssh-ed25519";
export const ECDSA = "ecdsa-sha2-nistp256";
export const SK_ED25519 = "sk-ssh-ed25519@openssh.com";
export const SK_ECDSA = "sk-ecdsa-sha2-nistp256@openssh.com";

/** The key types this verifier knows. */
export type SshKeyType = typeof ED25519 | typeof ECDSA | typeof SK_ED25519 | typeof SK_ECDSA;

/** A public key as the registry holds it. */
export interface SshPublicKey {
  readonly type: SshKeyType;
  /** The wire-format blob; its base64 is the second field of an OpenSSH public key line. */
  readonly blob: Buffer;
  /** `SHA256:<base64>`, as `ssh-keygen -l` prints it. */
  readonly fingerprint: string;
  /** A FIDO2 key: its signatures carry flags and a counter. */
  readonly hardware: boolean;
}

/** How many strings follow the type in a key's blob: Ed25519 `pk`; ECDSA `curve, Q`; `sk-` keys add `application`. */
const FIELDS: Readonly<Record<SshKeyType, number>> = {
  [ED25519]: 1,
  [ECDSA]: 2,
  [SK_ED25519]: 2,
  [SK_ECDSA]: 3,
};

const isKeyType = (type: string): type is SshKeyType => Object.hasOwn(FIELDS, type);

/** A reader of the SSH wire format; a short buffer throws `RangeError`. */
export class Reader {
  #at = 0;
  constructor(readonly buffer: Buffer) {}
  get done(): boolean {
    return this.#at === this.buffer.length;
  }
  take(length: number): Buffer {
    if (length < 0 || this.#at + length > this.buffer.length) throw new RangeError("short");
    const out = this.buffer.subarray(this.#at, this.#at + length);
    this.#at += length;
    return out;
  }
  uint32(): number {
    return this.take(4).readUInt32BE(0);
  }
  byte(): number {
    return this.take(1).readUInt8(0);
  }
  string(): Buffer {
    return this.take(this.uint32());
  }
}

export const uint32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
};

/** A wire string: its length, then its bytes. */
export const wireString = (value: Buffer | string): Buffer => {
  // a string is read as UTF-8 and a buffer is copied as it is
  const bytes = Buffer.from(value as string);
  return Buffer.concat([uint32(bytes.length), bytes]);
};

export const sha256 = (data: Buffer | string): Buffer => createHash("sha256").update(data).digest();

/** The fingerprint of a key blob. */
export const fingerprintOf = (blob: Buffer): string =>
  `SHA256:${sha256(blob).toString("base64").replaceAll("=", "")}`;

/** The strings after the type in a key's blob. */
export function fieldsOf(key: SshPublicKey): readonly Buffer[] {
  const reader = new Reader(key.blob);
  reader.string();
  return Array.from({ length: FIELDS[key.type] }, () => reader.string());
}

/** Reads a public key blob; undefined for a type this verifier does not accept (`ssh-rsa`, `ssh-dss`). */
export function publicKeyOfBlob(blob: Buffer): SshPublicKey | undefined {
  try {
    const reader = new Reader(blob);
    const type = reader.string().toString("utf8");
    if (!isKeyType(type)) return undefined;
    for (let at = 0; at < FIELDS[type]; at += 1) reader.string();
    if (!reader.done) return undefined;
    return {
      type,
      blob,
      fingerprint: fingerprintOf(blob),
      hardware: type === SK_ED25519 || type === SK_ECDSA,
    };
  } catch {
    // a blob that is short for what it says is no key: the answer below
  }
  return undefined;
}

/** Reads an OpenSSH public key line (`ssh-ed25519 AAAA… comment`). */
export function publicKeyOfLine(line: string): SshPublicKey | undefined {
  // Stryker disable next-line StringLiteral: equivalent: a line with no second field gets text that is no key blob, and no blob is no key either way
  const [type, base64 = ""] = line.trim().split(/\s+/);
  const key = publicKeyOfBlob(Buffer.from(base64, "base64"));
  return key?.type === type ? key : undefined;
}

/** A public key as the OpenSSH line (no comment). */
export const lineOfPublicKey = (key: SshPublicKey): string =>
  `${key.type} ${key.blob.toString("base64")}`;

const isEd25519 = (key: SshPublicKey): boolean => key.type === ED25519 || key.type === SK_ED25519;

/** The `node:crypto` key of a public key. */
export function nodeKeyOf(key: SshPublicKey): KeyObject {
  const fields = fieldsOf(key);
  if (isEd25519(key))
    return createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: (fields[0] ?? Buffer.alloc(0)).toString("base64url") },
      format: "jwk",
    });
  const point = fields[1] ?? Buffer.alloc(0);
  if (point.length !== 65 || point[0] !== 4) throw new RangeError("point");
  return createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
    format: "jwk",
  });
}

/** The application string of a FIDO2 key (`ssh:` for keys made by `ssh-keygen`). */
export const applicationOf = (key: SshPublicKey): Buffer => fieldsOf(key).at(-1) ?? Buffer.alloc(0);

/** The wire blob of an Ed25519 or ECDSA P-256 public key held as a `KeyObject`. */
export function publicKeyOfNode(key: KeyObject): SshPublicKey {
  const jwk = key.export({ format: "jwk" });
  const isEd = jwk.crv === "Ed25519";
  if (!isEd && jwk.crv !== "P-256")
    throw new TypeError("publicKeyOfNode: an Ed25519 or ECDSA P-256 key");
  const wire = isEd
    ? Buffer.concat([wireString(ED25519), wireString(Buffer.from(String(jwk.x), "base64url"))])
    : Buffer.concat([
        wireString(ECDSA),
        wireString("nistp256"),
        wireString(
          Buffer.concat([
            Buffer.from([4]),
            Buffer.from(String(jwk.x), "base64url"),
            Buffer.from(String(jwk.y), "base64url"),
          ]),
        ),
      ]);
  return {
    type: isEd ? ED25519 : ECDSA,
    blob: wire,
    fingerprint: fingerprintOf(wire),
    hardware: false,
  };
}
