/**
 * Review 0.1.4 (PR 1774, the spec owner's answer (c)): `@PiiPolicy({ action, maxMatchLength })` declares how long a match of a
 * project's detector can be. Validated at assembly; the mask says the longest bound of its policies (absent when one
 * declares none); a match longer than its policy's bound fails closed, naming the policy and never the text.
 */
import { describe, expect, it } from "vitest";
import { PiiAction, PiiPolicy, type PiiMatch, type PiiPolicyHandler } from "../../src/index.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { piiPolicyMetaOf, policyViolations } from "../../src/pii/policy-checks.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { DetectionMode, runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";

const clock = new VirtualClock();

function policyClass(name: string, maxMatchLength: unknown, length = 3) {
  @PiiPolicy({ name, action: PiiAction.mask(), maxMatchLength: maxMatchLength as never })
  class Found implements PiiPolicyHandler {
    findMatches(text: string): readonly PiiMatch[] {
      return text === "" ? [] : [{ start: 0, end: Math.min(length, text.length) }];
    }
  }
  return Found;
}

const runtimeOf = (cls: new () => object, onViolation?: (policy: string) => void) => {
  const meta = piiPolicyMetaOf(cls);
  if (meta === undefined) throw new Error("not a policy");
  return runtimePolicyOf({ meta, instance: new cls(), key: "k", clock, onViolation });
};

describe("maxMatchLength at assembly", () => {
  const codesOf = (value: unknown): string[] =>
    policyViolations([policyClass("bounded-pii-policy", value)]).map((found) => found.code);

  it("1 and 8192 pass", () => {
    expect(codesOf(1)).toEqual([]);
    expect(codesOf(8192)).toEqual([]);
  });

  it("0, negative, fractional, NaN, text and above 8192 are [pii.max-match-length-invalid]", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, "9", 8193, Infinity])
      expect(codesOf(bad)).toEqual(["pii.max-match-length-invalid"]);
  });
});

describe("the mask's bound", () => {
  const maskOf = (...classes: (new () => object)[]) =>
    observabilityMaskOf(
      new PiiPolicySet(
        classes.map((cls) => runtimeOf(cls)),
        "field-key",
      ),
      undefined,
      clock,
    );

  it("is the largest declared when every project detector declares one", () => {
    expect(
      maskOf(policyClass("a-pii-policy", 40), policyClass("b-pii-policy", 900)).maxMatchLength,
    ).toBe(900);
  });

  it("is absent when one project detector declares none", () => {
    expect(
      maskOf(policyClass("a-pii-policy", 40), policyClass("b-pii-policy", undefined))
        .maxMatchLength,
    ).toBeUndefined();
  });
});

describe("a match longer than its declared bound", () => {
  it("fails closed and names the policy, never the text; a match within the bound is found", async () => {
    const told: string[] = [];
    const within = runtimeOf(policyClass("fits-pii-policy", 5, 5), (policy) => told.push(policy));
    const beyond = runtimeOf(policyClass("long-pii-policy", 5, 6), (policy) => told.push(policy));

    expect((await within.find("abcdefgh", DetectionMode.WithoutModel)).findings).toHaveLength(1);
    await expect(beyond.find("abcdefgh", DetectionMode.WithoutModel)).rejects.toBeInstanceOf(
      PiiError.DetectionFailed,
    );
    expect(told).toEqual(["long-pii-policy"]);
  });

  it("makes the observability mask fail: the walk's strings are MASK_FAILED", async () => {
    const mask = observabilityMaskOf(
      new PiiPolicySet([runtimeOf(policyClass("long-pii-policy", 5, 6))], "field-key"),
      undefined,
      clock,
    );

    await expect(mask.valueOrThrow?.("abcdefgh secret")).rejects.toThrow();
    expect(JSON.stringify(await mask.value("abcdefgh secret"))).not.toContain("secret");
  });
});
