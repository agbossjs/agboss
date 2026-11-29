/**
 * #1356 (files-pii mutation shard): what a set rotating from a previous key finds and hashes — a value held under
 * the key rotated out keeps its token, each of the two keys rotating alone is a rotation, and a mask-cache key
 * names its role under the old root as it does under the new one.
 */
import { describe, expect, it } from "vitest";
import { PiiActionKind } from "../../src/pii/actions.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { DetectionMode } from "../../src/pii/runtime-policy.js";
import { PiiKeyPurpose, purposeDigestOf } from "../../src/pii/key-hierarchy.js";
import { tokenOf } from "../../src/pii/tokens.js";

const NEW = "new-key";
const OLD = "old-key";
const tokenize = { kind: PiiActionKind.Tokenize } as const;
const known = { value: "Dana Cohen", label: "name", action: tokenize };

describe("#1356: a sensitive value under the key rotated out", () => {
  it("keeps the token the thread already holds; with no rotation it makes one under its key", async () => {
    const oldToken = tokenOf("name", "Dana Cohen", OLD, {});
    const newToken = tokenOf("name", "Dana Cohen", NEW, {});
    const held = { [oldToken]: "Dana Cohen" };
    const rotating = new PiiPolicySet([], NEW, [known], NEW, { fieldKey: OLD });
    const plain = new PiiPolicySet([], NEW, [known], NEW);

    const text = "hello Dana Cohen";
    expect((await rotating.mask(text, held, DetectionMode.WithModel)).masked.text).toBe(
      `hello ${oldToken}`,
    );
    expect((await plain.mask(text, held, DetectionMode.WithModel)).masked.text).toBe(
      `hello ${newToken}`,
    );
    expect(rotating.maskNow(text)).toBe(`hello ${newToken}`);
  });
});

describe("#1356: each of the two keys rotating alone is a rotation", () => {
  it("the field key alone: the fingerprint is what it was under the old field key and the same root", () => {
    const rotating = new PiiPolicySet([], NEW, [], NEW, { fieldKey: OLD });

    expect(rotating.previousFingerprint).toBe(new PiiPolicySet([], OLD, [], NEW).fingerprint);
    expect(rotating.previousFingerprint).not.toBe(rotating.fingerprint);
  });

  it("the root alone: the fingerprint is what it was under the old root and the same field key", () => {
    const rotating = new PiiPolicySet([], NEW, [], NEW, { rootKey: OLD });

    expect(rotating.previousFingerprint).toBe(new PiiPolicySet([], NEW, [], OLD).fingerprint);
    expect(rotating.previousFingerprint).not.toBe(rotating.fingerprint);
  });
});

describe("#1356: the mask-cache key names its role", () => {
  it("in and out, under the root and under the root rotated out", () => {
    const rotating = new PiiPolicySet([], NEW, [], NEW, { rootKey: OLD });
    const digest = (root: string) => purposeDigestOf(root, PiiKeyPurpose.MaskCache, "text");

    expect(rotating.maskCacheKeyOf("text", true)).toBe(`in:${digest(NEW)}`);
    expect(rotating.maskCacheKeyOf("text", false)).toBe(`out:${digest(NEW)}`);
    expect(rotating.previousMaskCacheKeyOf("text", true)).toBe(`in:${digest(OLD)}`);
    expect(rotating.previousMaskCacheKeyOf("text", false)).toBe(`out:${digest(OLD)}`);
  });
});
