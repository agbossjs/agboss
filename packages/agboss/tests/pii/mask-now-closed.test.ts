/** Review 0.1.4: a text masked at once is never shown raw when a project's detector cannot answer at once. */
import { describe, expect, it } from "vitest";
import { PiiAction, PiiPolicy, type PiiMatch, type PiiPolicyHandler } from "../../src/index.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { policySetOf } from "./policy-set.helpers.js";

@PiiPolicy({ name: "later-pii-policy", action: PiiAction.mask() })
class LaterPiiPolicy implements PiiPolicyHandler {
  findMatches(): Promise<readonly PiiMatch[]> {
    return Promise.reject(new Error("down"));
  }
}

@PiiPolicy({ name: "throwing-pii-policy", action: PiiAction.mask() })
class ThrowingPiiPolicy implements PiiPolicyHandler {
  findMatches(): readonly PiiMatch[] {
    throw new Error("down");
  }
}

@PiiPolicy({ name: "bounded-pii-policy", action: PiiAction.mask(), maxMatchLength: 4 })
class BoundedPiiPolicy implements PiiPolicyHandler {
  findMatches(text: string): readonly PiiMatch[] {
    return text.startsWith("no") ? [] : [{ start: 0, end: text.length }];
  }
}

describe("a text masked at once", () => {
  it("is MASK_FAILED when a detector answers later or throws", () => {
    for (const policy of [LaterPiiPolicy, ThrowingPiiPolicy]) {
      const mask = observabilityMaskOf(policySetOf(policy));
      expect(mask.text("from Alice")).toBe(MASK_FAILED);
      expect(mask.text("")).toBe("");
      expect(mask.valueNow?.({ name: "Alice" })).toEqual({ name: MASK_FAILED });
    }
  });

  it("is MASK_FAILED for a match longer than its policy declared, masked for one within it", () => {
    const mask = observabilityMaskOf(policySetOf(BoundedPiiPolicy));
    expect(mask.text("Alice")).toBe(MASK_FAILED);
    expect(mask.text("Bob")).toBe("<bounded>");
    expect(mask.text("nobody")).toBe("nobody");
  });
});
