import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import {
  APPROVAL_NAMESPACE,
  SIGNERS_NAMESPACE,
  SignerRole,
  genesisHashOf,
  nextRegistryPayload,
  registryPayloadOf,
  type NewRegistryRecord,
  type RegistryRecord,
  type RegistrySigner,
} from "../../src/trust/registry.js";
import {
  lineOfPublicKey,
  publicKeyOfLine,
  publicKeyOfNode,
  sha256,
  uint32,
  wireString as string,
  type SshPublicKey,
} from "../../src/trust/ssh-key.js";
import { armorOfBlob, signSshsig, signedDataOf } from "../../src/trust/sshsig.js";
import { batchPayloadOf, lineOfBatch, textToSign, type ItemToSign } from "../../src/trust/batch.js";
import {
  batchFingerprintOf,
  ChangeKind,
  surfaceHashOf,
  type LedgerBatch,
  type VerifiedRecord,
} from "../../src/trust/ledger.js";

/** A signer of the tests: a key made for the test (never a real one) that signs like a software key or like a FIDO2 key. */
export interface TestSigner {
  readonly id: string;
  readonly key: SshPublicKey;
  readonly line: string;
  readonly sign: (text: string, namespace: string) => string;
}

/** A software Ed25519 key. */
export function softwareSigner(id: string): TestSigner {
  const pair = generateKeyPairSync("ed25519");
  const key = publicKeyOfNode(pair.publicKey);
  return {
    id,
    key,
    line: lineOfPublicKey(key),
    sign: (text, ns) => signSshsig(pair.privateKey, key, text, ns),
  };
}

/** A FIDO2 `sk-ssh-ed25519` key simulated: `flags` is what the authenticator reports (1 = touched). */
export function hardwareSigner(id: string, flags = 0x01): TestSigner {
  const pair = generateKeyPairSync("ed25519");
  const raw = Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const blob = Buffer.concat([string("sk-ssh-ed25519@openssh.com"), string(raw), string("ssh:")]);
  const key = must(publicKeyOfLine(`sk-ssh-ed25519@openssh.com ${blob.toString("base64")}`));
  const sign = (text: string, namespace: string): string => {
    const data = signedDataOf(namespace, "sha512", Buffer.from(text));
    const authenticated = Buffer.concat([
      sha256("ssh:"),
      Buffer.from([flags]),
      uint32(1),
      sha256(data),
    ]);
    const signature = Buffer.concat([
      string("sk-ssh-ed25519@openssh.com"),
      string(nodeSign(null, authenticated, pair.privateKey)),
      Buffer.from([flags]),
      uint32(1),
    ]);
    return armorOfBlob(
      Buffer.concat([
        Buffer.from("SSHSIG"),
        uint32(1),
        string(blob),
        string(namespace),
        string(""),
        string("sha512"),
        string(signature),
      ]),
    );
  };
  return { id, key, line: lineOfPublicKey(key), sign };
}

const asRegistrySigner = (one: TestSigner, role: SignerRole): RegistrySigner => ({
  id: one.id,
  publicKey: one.line,
  role,
  kind: "ssh-key",
});

/** A registry under construction in a test. */
export class TestRegistry {
  readonly records: RegistryRecord[] = [];
  /** The first approver signs the genesis. */
  constructor(first: TestSigner) {
    this.append(first, {
      op: "genesis",
      signer: asRegistrySigner(first, SignerRole.Approver),
      timestamp: "2026-01-01T00:00:00Z",
    });
  }
  append(by: TestSigner, next: NewRegistryRecord): RegistryRecord {
    const last = this.records.at(-1);
    const first = this.records[0];
    const payload = nextRegistryPayload(
      last,
      first === undefined ? undefined : genesisHashOf(first),
      next,
      by.key.fingerprint,
    );
    const record = {
      ...payload,
      signature: by.sign(registryPayloadOf(payload), SIGNERS_NAMESPACE),
    };
    this.records.push(record);
    return record;
  }
  add(by: TestSigner, who: TestSigner, role: SignerRole = SignerRole.Approver): RegistryRecord {
    return this.append(by, {
      op: "add",
      signer: asRegistrySigner(who, role),
      timestamp: "2026-01-02T00:00:00Z",
    });
  }
  get text(): string {
    return `${this.records.map((one) => JSON.stringify(one)).join("\n")}\n`;
  }
  get genesisHash(): string {
    return genesisHashOf(must(this.records[0]));
  }
}

/** A ledger under construction in a test. */
export class TestLedger {
  readonly lines: string[] = [];
  constructor(readonly registry: TestRegistry) {}
  sign(
    by: TestSigner,
    items: readonly ItemToSign[],
    timestamp = "2026-02-01T00:00:00Z",
    batchId?: string,
  ): string {
    const payload = batchPayloadOf(
      this.registry.genesisHash,
      by.key.fingerprint,
      timestamp,
      items,
      batchId,
    );
    const line = lineOfBatch(payload, by.sign(textToSign(payload), APPROVAL_NAMESPACE));
    this.lines.push(line);
    return payload.batchId;
  }
  /** What a cutoff names the batches `ids` by: the fingerprint of each line as it was signed. */
  fingerprints(...ids: readonly string[]): string[] {
    return ids.map((id) => {
      const line = this.lines.find(
        (one) => (JSON.parse(one) as { batchId: string }).batchId === id,
      );
      return batchFingerprintOf(JSON.parse(must(line)) as LedgerBatch);
    });
  }
  get text(): string {
    return `${this.lines.join("\n")}\n`;
  }
}

/**
 * An item to sign. `surfaceHash` is a label of the test; with `parts` given the item carries them (and the
 * label as the part `tag`) and its surface hash is the one the parts give, as a signed entry must be.
 */
export const itemOf = (
  itemId: string,
  surfaceHash: string,
  previous: readonly VerifiedRecord[] = [],
  extra: Partial<ItemToSign> = {},
): ItemToSign => {
  const itemKind = itemId.split(":")[0] ?? "case";
  const parts = extra.parts === undefined ? undefined : { ...extra.parts, tag: surfaceHash };
  return {
    itemId,
    itemKind,
    previous,
    changeKind: ChangeKind.Structural,
    ...extra,
    surfaceHash: parts === undefined ? surfaceHash : surfaceHashOf({ itemKind, parts }),
    ...(parts === undefined ? {} : { parts }),
  };
};

/** An item whose parts are exactly `parts`, its surface hash the one they give. */
export const itemWithParts = (
  itemId: string,
  parts: Readonly<Record<string, string>>,
  previous: readonly VerifiedRecord[] = [],
  extra: Partial<ItemToSign> = {},
): ItemToSign => {
  const itemKind = itemId.split(":")[0] ?? "case";
  return {
    itemId,
    itemKind,
    previous,
    changeKind: ChangeKind.Structural,
    ...extra,
    surfaceHash: surfaceHashOf({ itemKind, parts }),
    parts,
  };
};

/** A value that must be there: the tests read lists and maps whose members they just made. */
export function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}
