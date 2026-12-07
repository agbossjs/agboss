/**
 * #1346: what `PiiPolicySet.fingerprint` (the key of a cached masked transcription) tells apart — a policy's
 * own `secret` (by a key id, never the key), a `mask({ pattern })` regex (source and flags, not `{}`) and
 * the model provider of a model-backed policy — and what its rotation lookup (`previousFingerprint`) is.
 */
import { describe, expect, it } from "vitest";
import { PiiKind, PiiPolicy } from "../../src/index.js";
import { PiiKeyPurpose, purposeDigestOf } from "../../src/pii/key-hierarchy.js";
import { piiPolicyMetaOf } from "../../src/pii/policy-checks.js";
import { policyKeyIdsOf } from "../../src/pii/policy-hash.js";
import { piiRuntimeOf } from "../../src/pii/runtime.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { ProviderOne, ProviderTwo } from "./fingerprint-1346.fixture.js";
import { OwnKeyPiiPolicy } from "./keyed.fixture.js";

const ROOT = "application-root-key";

const metaOf = (cls: new () => object): NonNullable<ReturnType<typeof piiPolicyMetaOf>> => {
  const meta = piiPolicyMetaOf(cls);
  if (meta === undefined) throw new Error("not a policy");
  return meta;
};

const policyOf = (
  cls: new () => object,
  key: string,
  previousKey?: string,
): ReturnType<typeof runtimePolicyOf> => {
  const meta = piiPolicyMetaOf(cls);
  if (meta === undefined) throw new Error("not a policy");
  return runtimePolicyOf({ meta, instance: new cls(), key, previousKey });
};
const setOf = (...policies: ReturnType<typeof policyOf>[]): PiiPolicySet =>
  new PiiPolicySet(policies, ROOT);

@PiiPolicy({
  name: "regex-a-pii-policy",
  rules: [PiiKind.Email.mask({ pattern: /a+/ })],
})
class RegexA {}
@PiiPolicy({
  name: "regex-a-pii-policy",
  rules: [PiiKind.Email.mask({ pattern: /b+/ })],
})
class RegexB {}
@PiiPolicy({
  name: "regex-a-pii-policy",
  rules: [PiiKind.Email.mask({ pattern: /a+/i })],
})
class RegexAFlagged {}

@PiiPolicy({
  name: "model-pii-policy",
  rules: [PiiKind.Email.tokenize()],
  model: "m/detector",
  modelProvider: ProviderOne,
})
class ModelOne {}
@PiiPolicy({
  name: "model-pii-policy",
  rules: [PiiKind.Email.tokenize()],
  model: "m/detector",
  modelProvider: ProviderTwo,
})
class ModelTwo {}
@PiiPolicy({
  name: "model-pii-policy",
  rules: [PiiKind.Email.tokenize()],
  model: "m/detector",
})
class ModelDefault {}

describe("#1346: a policy's own secret is part of the fingerprint", () => {
  it("another key under the same name and rules is another fingerprint", () => {
    const one = setOf(policyOf(OwnKeyPiiPolicy, "K1"));
    const two = setOf(policyOf(OwnKeyPiiPolicy, "K2"));

    expect(one.fingerprint).not.toBe(two.fingerprint);
    expect(one.fingerprint).toBe(setOf(policyOf(OwnKeyPiiPolicy, "K1")).fingerprint);
  });

  it("never holds the key, only a key id: the digest of a different key is no digest of this one", () => {
    const fingerprint = setOf(policyOf(OwnKeyPiiPolicy, "K1")).fingerprint;
    expect(fingerprint).not.toContain("K1");
    expect(purposeDigestOf("K1", PiiKeyPurpose.KeyId, "")).not.toBe("K1");
  });

  it("a key id is the key-id digest of the key under its own purpose (the current key, or the key rotated out)", () => {
    const policy = policyOf(OwnKeyPiiPolicy, "K2", "K1");

    expect(policyKeyIdsOf([policy], false)).toEqual([
      purposeDigestOf("K2", PiiKeyPurpose.KeyId, ""),
    ]);
    expect(policyKeyIdsOf([policy], true)).toEqual([
      purposeDigestOf("K1", PiiKeyPurpose.KeyId, ""),
    ]);
    expect(policyKeyIdsOf([policyOf(OwnKeyPiiPolicy, "K2")], true)).toEqual([
      purposeDigestOf("K2", PiiKeyPurpose.KeyId, ""),
    ]);
  });

  it("a policy's previous secret is what the rotation lookup hashes, even with the application's keys not rotating", () => {
    const rotating = setOf(policyOf(OwnKeyPiiPolicy, "K2", "K1"));

    expect(rotating.previousFingerprint).toBe(setOf(policyOf(OwnKeyPiiPolicy, "K1")).fingerprint);
    expect(rotating.previousFingerprint).not.toBe(rotating.fingerprint);
  });

  it("no previous secret on any policy and none on the set: no rotation lookup", () => {
    expect(setOf(policyOf(OwnKeyPiiPolicy, "K1")).previousFingerprint).toBeUndefined();
  });

  it("a rotation of the application's key alone still changes each policy's key id", () => {
    const rotating = new PiiPolicySet([policyOf(OwnKeyPiiPolicy, "K2", "K1")], ROOT, [], ROOT, {
      fieldKey: "old-field",
      rootKey: "old-root",
    });

    expect(rotating.previousFingerprint).toBe(
      new PiiPolicySet([policyOf(OwnKeyPiiPolicy, "K1")], "old-field", [], "old-root").fingerprint,
    );
  });
});

describe("#1346: a mask({ pattern }) regex is hashed by its source and flags", () => {
  it("two patterns are two fingerprints and two file-cache digests", () => {
    const a = setOf(policyOf(RegexA, ROOT));
    const b = setOf(policyOf(RegexB, ROOT));

    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect(a.redactionDigestOf([])).not.toBe(b.redactionDigestOf([]));
  });

  it("the same source with other flags is another fingerprint", () => {
    expect(setOf(policyOf(RegexA, ROOT)).fingerprint).not.toBe(
      setOf(policyOf(RegexAFlagged, ROOT)).fingerprint,
    );
  });

  it("an equal pattern is an equal fingerprint", () => {
    expect(setOf(policyOf(RegexA, ROOT)).fingerprint).toBe(
      setOf(policyOf(RegexA, ROOT)).fingerprint,
    );
  });
});

describe("#1346: the model provider of a model-backed policy is part of the fingerprint", () => {
  it("another provider (or none) is another fingerprint and file-cache digest", () => {
    const one = setOf(policyOf(ModelOne, ROOT));
    const two = setOf(policyOf(ModelTwo, ROOT));
    const none = setOf(policyOf(ModelDefault, ROOT));

    expect(new Set([one.fingerprint, two.fingerprint, none.fingerprint]).size).toBe(3);
    expect(new Set([one, two, none].map((set) => set.redactionDigestOf([]))).size).toBe(3);
  });
});

describe("#1346: the file-cache digest holds no key", () => {
  it("another own secret leaves a redacted copy's digest as it was (a copy holds no token)", () => {
    expect(setOf(policyOf(OwnKeyPiiPolicy, "K1")).redactionDigestOf([])).toBe(
      setOf(policyOf(OwnKeyPiiPolicy, "K2")).redactionDigestOf([]),
    );
  });
});

describe("#1346: the cascade-resolved detection model and provider are part of the fingerprint", () => {
  const resolved = (model: string, modelProvider?: string) =>
    runtimePolicyOf({
      meta: metaOf(ModelDefault),
      instance: new ModelDefault(),
      key: ROOT,
      detector: { model, modelProvider },
    });

  it("another resolved model or provider (workflow, application or profile level) is another fingerprint and file-cache digest", () => {
    const base = setOf(resolved("m/a", "p-one"));
    const otherModel = setOf(resolved("m/b", "p-one"));
    const otherProvider = setOf(resolved("m/a", "p-two"));
    const noProvider = setOf(resolved("m/a"));

    const sets = [base, otherModel, otherProvider, noProvider];
    expect(new Set(sets.map((set) => set.fingerprint)).size).toBe(4);
    expect(new Set(sets.map((set) => set.redactionDigestOf([]))).size).toBe(4);
    expect(base.fingerprint).toBe(setOf(resolved("m/a", "p-one")).fingerprint);
  });

  it("a resolved detector that says what the policy says is the policy without a cascade; its own provider yields to the resolved one", () => {
    expect(setOf(resolved("m/detector")).fingerprint).toBe(
      setOf(policyOf(ModelDefault, ROOT)).fingerprint,
    );
    expect(setOf(policyOf(ModelOne, ROOT)).fingerprint).not.toBe(
      setOf(policyOf(ModelTwo, ROOT)).fingerprint,
    );
  });

  it("the runtime hands the assembly's resolved detector to its policies: another resolved provider is another set fingerprint", () => {
    const runtimeWith = (modelProvider: string) =>
      piiRuntimeOf(
        {
          byElement: new Map([["agent", [ModelDefault]]]),
          observability: [ModelDefault],
          model: [ModelDefault],
          excludes: { workflow: [], byElement: new Map() },
          chains: [],
          classes: [ModelDefault],
          detectors: [{ name: "model-pii-policy", model: "m/detector", modelProvider }],
        },
        {
          resolve: (cls): unknown => new (cls as new () => unknown)(),
          processEnv: {},
          detectionOf: () => () => Promise.resolve({ ranges: [], usage: [] }),
          contexts: {} as never,
          fieldKey: ROOT,
        },
      );

    expect(runtimeWith("p-one").policiesOf("agent").fingerprint).not.toBe(
      runtimeWith("p-two").policiesOf("agent").fingerprint,
    );
    expect(runtimeWith("p-one").policiesOf("agent").fingerprint).toBe(
      runtimeWith("p-one").policiesOf("agent").fingerprint,
    );
  });
});
