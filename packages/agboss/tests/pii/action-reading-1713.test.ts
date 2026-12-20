/**
 * #1713 — the units of what an action's model calls and an embedding read through: an action's reading
 * (none without a PII runtime, fail closed when the run's sensitive context values are unknown) and the
 * placeholder reading of an embedding (the spend of every text's detection kept).
 */
import { describe, expect, it, vi } from "vitest";
import { actionReadingOf } from "../../src/pii/action-reading.js";
import { readingPoliciesNow, withModelReading } from "../../src/pii/model-boundary.js";
import { placeholderReadingOf } from "../../src/pii/placeholder-reading.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { PiiError } from "../../src/core/error-families/guardrail-errors.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { usd } from "../../src/units/index.js";

const NO_POLICIES = new PiiPolicySet([], "field-key");

const piiOf = (hasSensitiveContexts: boolean) => ({
  workflowPolicies: NO_POLICIES,
  contextValuesOf: vi.fn(() => []),
  hasSensitiveContexts,
});

const record = (caller: string): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(0.125),
  costSource: CostSource.Api,
});

describe("#1713: an action's reading", () => {
  it("is none without the workflow's PII runtime", () => {
    expect(actionReadingOf(undefined, {})).toBeUndefined();
  });

  it("asks no context values of a run whose contexts are not known, when none of them is sensitive", () => {
    const pii = piiOf(false);

    expect(actionReadingOf(pii, {})).toBeUndefined();
    expect(pii.contextValuesOf).not.toHaveBeenCalled();
  });

  it("refuses every text of a run whose sensitive context values are unknown, even with no policy declared", async () => {
    const reading = actionReadingOf(piiOf(true), {});

    if (reading === undefined)
      throw new Error("a run with unknown sensitive context values reads through no reading");
    // the set it reads through says it masks: never an empty one, which a caller would skip
    const policies = withModelReading(reading, () => Promise.resolve(readingPoliciesNow()));
    expect((await policies)?.isEmpty).toBe(false);
    const refused = await reading(["hello"]).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PiiError.Refused);
    expect(refused).toMatchObject({
      piiKind: "sensitive-context",
      refusal:
        "the run's sensitive context values are not known here: the call would read without them, so it is refused",
      usage: [],
    });
  });
});

describe("#1713: an embedding's placeholder reading", () => {
  it("keeps the spend of every text's detection", async () => {
    const set = {
      mask: (text: string) =>
        Promise.resolve({
          masked: { text: `masked ${text}`, tokens: {}, blocked: [] },
          usage: [record(`detect:${text}`)],
        }),
      refusalError: () => Promise.resolve(undefined),
    };

    const reading = await placeholderReadingOf(set as never, ["first", "second"]);

    expect(reading.texts).toEqual(["masked first", "masked second"]);
    expect(reading.usage.map((each) => each.caller)).toEqual(["detect:first", "detect:second"]);
  });
});
