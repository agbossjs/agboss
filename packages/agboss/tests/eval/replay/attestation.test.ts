/**
 * #863 PR C, decision 142: a pull request replays only a cache an attester signed. Every way an attestation can fail to
 * count — a forged signature, the wrong namespace, another registry, a key that is no attester, a revoked or retired
 * one, a sequence out of range, a body edited after signing — is a refusal that says why, and a file the attestation does
 * not list, or one changed after it, is refused by its raw bytes.
 */
import { describe, expect, it } from "vitest";
import {
  cacheAttestationPayloadOf,
  cacheAttestationProblemOf,
  cacheBodyOf,
  cacheDigestOf,
  cacheEntryProblemOf,
  EVAL_CACHE_ATTESTATION_FILE,
  EVAL_CACHE_ATTESTATION_NAMESPACE,
  EVAL_CACHE_ATTESTATION_SCHEMA,
  isAttestedCacheName,
  parseCacheAttestation,
  type EvalCacheAttestationFile,
  type EvalCacheBody,
} from "../../../src/eval/replay/attestation.js";
import { BUILD_ATTESTATION_NAMESPACE } from "../../../src/manifest/manifest-types.js";
import { canonicalJson, sha256Hex } from "../../../src/trust/canonical.js";
import { SignerRole, cutoffDigestOf, type RegistrySigner } from "../../../src/trust/registry.js";
import { verifyRegistry } from "../../../src/trust/registry-verify.js";
import { TestRegistry, softwareSigner, type TestSigner } from "../../trust/support.js";

const name = (char: string): string => `replay-run-${char.repeat(32)}.json`;
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

const BODY: EvalCacheBody = cacheBodyOf(
  {
    [name("b")]: sha256Hex(bytesOf("two")),
    [name("a")]: sha256Hex(bytesOf("one")),
  },
  "2026-12-05T10:00:00.000Z",
  "c0ffee",
);

const approver = softwareSigner("approver");
const attester = softwareSigner("ci");

const entryOf = (who: TestSigner, role: SignerRole): RegistrySigner => ({
  id: who.id,
  publicKey: who.line,
  role,
  kind: "ssh-key",
});

/** The registry of the attacks: an approver (the genesis) and the attester `ci`, added at sequence 1. */
function registryOf(then?: (registry: TestRegistry) => void): {
  readonly source: TestRegistry;
  readonly verified: ReturnType<typeof verifyRegistry>;
} {
  const source = new TestRegistry(approver);
  source.add(approver, attester, SignerRole.Attester);
  then?.(source);
  return {
    source,
    verified: verifyRegistry(source.text, { genesisHash: source.genesisHash }, "none"),
  };
}

interface Signed {
  readonly by?: TestSigner;
  readonly namespace?: string;
  readonly genesis?: string;
  readonly sequence?: number;
  readonly claimed?: TestSigner;
}

/** The file the attester signs, with any one thing an attacker would vary. */
function signedBy(
  source: TestRegistry,
  over: Signed = {},
  body: EvalCacheBody = BODY,
): EvalCacheAttestationFile {
  const by = over.by ?? attester;
  const genesis = over.genesis ?? source.genesisHash;
  const sequence = over.sequence ?? 1;
  return {
    ...body,
    attestation: {
      signer: (over.claimed ?? by).key.fingerprint,
      registryGenesisHash: genesis,
      registrySequence: sequence,
      signature: by.sign(
        cacheAttestationPayloadOf(cacheDigestOf(body), genesis, sequence),
        over.namespace ?? EVAL_CACHE_ATTESTATION_NAMESPACE,
      ),
    },
  };
}

describe("the body", () => {
  it("is in code-unit order of the names whatever order they were given in, and carries its schema", () => {
    expect(Object.keys(BODY.entries)).toStrictEqual([name("a"), name("b")]);
    expect(BODY.schema).toBe(EVAL_CACHE_ATTESTATION_SCHEMA);
    expect(BODY.attestedAt).toBe("2026-12-05T10:00:00.000Z");
    expect(BODY.commitHash).toBe("c0ffee");
  });

  it("has a digest that the attestation beside it never changes, and that any field of it changes", () => {
    const { source } = registryOf();
    const file = signedBy(source);
    expect(cacheDigestOf(file)).toBe(cacheDigestOf(BODY));
    for (const other of [
      cacheBodyOf(BODY.entries, "2026-12-05T10:00:01.000Z", "c0ffee"),
      cacheBodyOf(BODY.entries, BODY.attestedAt, "beef"),
      cacheBodyOf(
        { ...BODY.entries, [name("c")]: sha256Hex(bytesOf("three")) },
        BODY.attestedAt,
        "c0ffee",
      ),
      cacheBodyOf(
        { ...BODY.entries, [name("a")]: sha256Hex(bytesOf("changed")) },
        BODY.attestedAt,
        "c0ffee",
      ),
    ])
      expect(cacheDigestOf(other)).not.toBe(cacheDigestOf(BODY));
  });

  it("is what the attester signs together with the registry it is bound to", () => {
    expect(cacheAttestationPayloadOf("d", "g", 3)).toBe(
      canonicalJson({ cacheDigest: "d", registryGenesisHash: "g", registrySequence: 3 }),
    );
    expect(cacheAttestationPayloadOf("d", "g", 3)).not.toBe(cacheAttestationPayloadOf("d", "g", 4));
    expect(cacheAttestationPayloadOf("d", "g", 3)).not.toBe(cacheAttestationPayloadOf("d", "h", 3));
    expect(cacheAttestationPayloadOf("d", "g", 3)).not.toBe(cacheAttestationPayloadOf("e", "g", 3));
  });

  it("is signed in a namespace of its own", () => {
    expect(EVAL_CACHE_ATTESTATION_NAMESPACE).toBe("agboss.eval-cache.v1");
    expect(EVAL_CACHE_ATTESTATION_FILE).toBe("cache-attestation.json");
  });
});

describe("an attestation that counts", () => {
  it("is one an attester signed in the namespace, bound to the registry, at a sequence it existed at", () => {
    const { source, verified } = registryOf();
    expect(cacheAttestationProblemOf(signedBy(source), verified)).toBeUndefined();
  });

  it("is still one after other signers joined, at any sequence up to the head", () => {
    const { source, verified } = registryOf((registry) =>
      registry.add(approver, softwareSigner("other"), SignerRole.Attester),
    );
    expect(cacheAttestationProblemOf(signedBy(source, { sequence: 1 }), verified)).toBeUndefined();
    expect(cacheAttestationProblemOf(signedBy(source, { sequence: 2 }), verified)).toBeUndefined();
  });
});

describe("a forged attestation is refused, in these words", () => {
  it("a registry with only warnings still counts: nothing is pinned outside CI, the chain is whole", () => {
    const { source } = registryOf();
    const unpinned = verifyRegistry(source.text, {}, "none");

    expect(unpinned.findings.some((one) => one.severity === "warning")).toBe(true);
    expect(cacheAttestationProblemOf(signedBy(source), unpinned)).toBeUndefined();
  });

  it("a registry that is not one: none, or one that does not verify against its pin", () => {
    const { source } = registryOf();
    const empty = verifyRegistry("", {}, "none");
    expect(cacheAttestationProblemOf(signedBy(source), empty)).toBe(
      "the project has no signers registry",
    );
    const pinned = verifyRegistry(source.text, { genesisHash: "f".repeat(64) }, "none");
    expect(cacheAttestationProblemOf(signedBy(source), pinned)).toBe(
      "the signers registry does not verify",
    );
  });

  it("another registry's genesis", () => {
    const { source, verified } = registryOf();
    expect(cacheAttestationProblemOf(signedBy(source, { genesis: "e".repeat(64) }), verified)).toBe(
      "the attestation is bound to another registry",
    );
  });

  it("a key no registered signer holds, even one that signs its own claim", () => {
    const { source, verified } = registryOf();
    const stranger = softwareSigner("stranger");
    expect(cacheAttestationProblemOf(signedBy(source, { by: stranger }), verified)).toBe(
      "the attestation is signed by a key no registered signer holds",
    );
  });

  it("a signer that is not an attester: an approver cannot attest a cache", () => {
    const { source, verified } = registryOf();
    expect(cacheAttestationProblemOf(signedBy(source, { by: approver }), verified)).toBe(
      "approver is not an attester",
    );
  });

  it("a revoked signer, even for a sequence before its revocation", () => {
    const { source, verified } = registryOf((registry) =>
      registry.append(approver, {
        op: "revoke",
        signer: entryOf(attester, SignerRole.Attester),
        timestamp: "2026-01-03T00:00:00Z",
        ledgerCutoffDigest: cutoffDigestOf([]),
      }),
    );
    expect(cacheAttestationProblemOf(signedBy(source, { sequence: 1 }), verified)).toBe(
      "ci's key is revoked",
    );
  });

  it("a retired signer after its retirement, and not before", () => {
    const { source, verified } = registryOf((registry) =>
      registry.append(approver, {
        op: "retire",
        signer: entryOf(attester, SignerRole.Attester),
        timestamp: "2026-01-03T00:00:00Z",
        ledgerCutoffDigest: cutoffDigestOf([]),
      }),
    );
    expect(cacheAttestationProblemOf(signedBy(source, { sequence: 1 }), verified)).toBeUndefined();
    expect(cacheAttestationProblemOf(signedBy(source, { sequence: 2 }), verified)).toBe(
      "ci's key was retired before this attestation was made",
    );
  });

  it("a sequence its signer did not exist at, or one beyond the registry", () => {
    const { source, verified } = registryOf();
    const words =
      "the attestation names a registry sequence its signer did not exist at, or one beyond the registry";
    expect(cacheAttestationProblemOf(signedBy(source, { sequence: 0 }), verified)).toBe(words);
    expect(cacheAttestationProblemOf(signedBy(source, { sequence: 2 }), verified)).toBe(words);
  });

  it("a signature of another namespace: the build's attestation, the registry's, a made-up one", () => {
    const { source, verified } = registryOf();
    for (const namespace of [
      BUILD_ATTESTATION_NAMESPACE,
      "agboss.signers.v1",
      "agboss.eval-cache.v2",
    ])
      expect(cacheAttestationProblemOf(signedBy(source, { namespace }), verified)).toBe(
        "the attestation's signature does not verify",
      );
  });

  it("a signature by another key under the attester's fingerprint", () => {
    const { source, verified } = registryOf();
    const stranger = softwareSigner("stranger");
    expect(
      cacheAttestationProblemOf(signedBy(source, { by: stranger, claimed: attester }), verified),
    ).toBe("the attestation's signature does not verify");
  });

  it("a body edited after it was signed: a file added, one changed, the commit or the time", () => {
    const { source, verified } = registryOf();
    const signed = signedBy(source);
    const edits: EvalCacheAttestationFile[] = [
      { ...signed, entries: { ...signed.entries, [name("c")]: sha256Hex(bytesOf("planted")) } },
      { ...signed, entries: { ...signed.entries, [name("a")]: sha256Hex(bytesOf("planted")) } },
      { ...signed, commitHash: "beef" },
      { ...signed, attestedAt: "2030-01-01T00:00:00.000Z" },
    ];
    for (const edited of edits)
      expect(cacheAttestationProblemOf(edited, verified)).toBe(
        "the attestation's signature does not verify",
      );
  });

  it("a signature moved to another registry sequence", () => {
    const { source, verified } = registryOf((registry) =>
      registry.add(approver, softwareSigner("other"), SignerRole.Attester),
    );
    const signed = signedBy(source, { sequence: 1 });
    expect(
      cacheAttestationProblemOf(
        { ...signed, attestation: { ...signed.attestation, registrySequence: 2 } },
        verified,
      ),
    ).toBe("the attestation's signature does not verify");
  });
});

describe("the files an attestation covers", () => {
  it("are the flat entries of the cache and the Judge Gate's verdicts, by exact name", () => {
    const hex = "0123456789abcdef".repeat(2);
    for (const good of [
      `replay-step-${hex}.json`,
      `replay-run-${hex}.json`,
      `replay-judge-${hex}.json`,
      `judge-gate-${hex}.json`,
    ])
      expect(isAttestedCacheName(good)).toBe(true);
    for (const bad of [
      EVAL_CACHE_ATTESTATION_FILE,
      `replay-last-run-${hex}.json`,
      `replay-run-${hex}.json.tmp`,
      `.replay-run-${hex}.json.abc123.tmp`,
      `replay-run-${hex.slice(1)}.json`,
      `replay-run-${hex}0.json`,
      `replay-run-${hex.toUpperCase()}.json`,
      `sub/replay-run-${hex}.json`,
      `../replay-run-${hex}.json`,
      `replay-other-${hex}.json`,
      "",
    ])
      expect(isAttestedCacheName(bad)).toBe(false);
  });

  it("are held to the digest of their raw bytes, before anything parses them", () => {
    const { source } = registryOf();
    const file = signedBy(source);
    expect(cacheEntryProblemOf(file, name("a"), bytesOf("one"))).toBeUndefined();
    expect(cacheEntryProblemOf(file, name("b"), bytesOf("two"))).toBeUndefined();
    expect(cacheEntryProblemOf(file, name("a"), bytesOf("one "))).toBe(
      `${name("a")} changed after it was attested`,
    );
    expect(cacheEntryProblemOf(file, name("a"), bytesOf("two"))).toBe(
      `${name("a")} changed after it was attested`,
    );
  });

  it("are refused when the attestation does not list them, and a name of Object's is not a listing", () => {
    const { source } = registryOf();
    const file = signedBy(source);
    for (const other of [name("c"), "constructor", "toString", "__proto__", "hasOwnProperty"])
      expect(cacheEntryProblemOf(file, other, bytesOf("one"))).toBe(
        `${other} is not listed by the attestation`,
      );
  });
});

describe("the attestation file as it is read", () => {
  const { source } = registryOf();
  const good = (): Record<string, unknown> =>
    JSON.parse(JSON.stringify(signedBy(source))) as Record<string, unknown>;

  it("is exactly an attestation", () => {
    expect(parseCacheAttestation(good())).toStrictEqual(signedBy(source));
  });

  it("is nothing else: another schema, an unknown field, a missing one, a name or a digest that is no entry's", () => {
    const attestation = good().attestation as Record<string, unknown>;
    const entries = good().entries as Record<string, unknown>;
    const bad: unknown[] = [
      undefined,
      null,
      "text",
      [],
      { ...good(), schema: 2 },
      { ...good(), extra: true },
      { ...good(), attestation: undefined },
      { ...good(), attestation: { ...attestation, extra: 1 } },
      { ...good(), attestation: { ...attestation, signer: undefined } },
      { ...good(), attestation: { ...attestation, registrySequence: -1 } },
      { ...good(), attestation: { ...attestation, registrySequence: 1.5 } },
      { ...good(), attestation: { ...attestation, signature: 7 } },
      { ...good(), commitHash: undefined },
      { ...good(), attestedAt: 3 },
      { ...good(), entries: { ...entries, "../x.json": sha256Hex(bytesOf("x")) } },
      { ...good(), entries: { [EVAL_CACHE_ATTESTATION_FILE]: sha256Hex(bytesOf("x")) } },
      { ...good(), entries: { [name("a")]: "not a digest" } },
      { ...good(), entries: { [name("a")]: sha256Hex(bytesOf("x")).toUpperCase() } },
      { ...good(), entries: { [name("a")]: `0${sha256Hex(bytesOf("x"))}` } },
      { ...good(), entries: { [name("a")]: `${sha256Hex(bytesOf("x"))}0` } },
    ];
    for (const one of bad) expect(parseCacheAttestation(one)).toBeUndefined();
  });

  it("may list no files at all", () => {
    expect(parseCacheAttestation({ ...good(), entries: {} })).toStrictEqual({
      ...signedBy(source),
      entries: {},
    });
  });
});
