/**
 * #1703 AC6: the `ArbiterDecisionModel` of a hybrid arbiter asks a feature set like any decision model: the set's
 * questions go out with their versions kept aside, the answers come back typed, and the call's `decision` rides on its
 * usage to the step's record; `questions` and `features` together, or neither, is refused before any call.
 */
import { describe, expect, it, vi } from "vitest";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../../src/finops/usage.js";
import { createArbiterModels } from "../../../src/flow/runtime/launch/arbiter-call.js";
import { Decision } from "../../../src/llm/decisions.js";
import { defineFeatures } from "../../../src/llm/features/feature-set.js";
import { usd } from "../../../src/units/index.js";
import { memo } from "../../helpers/memo.js";

const makeFeatures = () =>
  defineFeatures({
    name: "panel",
    features: {
      fit: Decision.boolean("A fit?"),
      risk: Decision.choice("The risk?", { low: null, high: null }),
    },
  });
const features = memo(makeFeatures);

const record: UsageRecord = {
  provider: "p",
  ...ZERO_USAGE,
  caller: "arbiter:panel-arbiter",
  model: "typesafe/jev-1.13",
  costUsd: usd(0.5),
  costSource: CostSource.Api,
};
const answers = {
  fit: { type: "boolean", probability: 0.75 },
  risk: { type: "choice", choice: "low", probabilities: { low: 1, high: 0 }, confidence: 1 },
};

function setup() {
  const decide = vi.fn(() => Promise.resolve({ answers, usage: record }));
  const deps = {
    decide,
    gateway: { decide, chatModel: vi.fn() } as never,
    chatDefaults: { temperature: 0, maxTokens: 1000 },
  };
  const spent: UsageRecord[] = [];
  const call = { spent, beforeCall: vi.fn(() => Promise.resolve()) };
  const model = createArbiterModels(
    "panel-arbiter",
    { kind: "jev", model: "typesafe/jev-1.13" },
    deps,
    "Judge.",
  );
  return { decide, spent, call, model };
}

describe("#1703 AC6: an arbiter asks a feature set", () => {
  it("AC6: the set's questions go out with their versions; the answers are returned and kept on the usage", async () => {
    const { decide, spent, call, model } = setup();

    const read = await model.metered(call).decide({ state: "s", features: features() });

    expect(read).toBe(answers);
    expect(decide).toHaveBeenCalledWith({
      caller: "arbiter:panel-arbiter",
      model: "typesafe/jev-1.13",
      request: {
        state: "s",
        questions: features().questions,
        featureSet: {
          name: "panel",
          hash: features().hash,
          origin: features().origin,
          hashes: features().hashes,
        },
      },
    });
    expect(spent[0]?.decision).toEqual({
      set: "panel",
      setHash: features().hash,
      model: "typesafe/jev-1.13",
      answers: {
        fit: { hash: features().hashes.fit, answer: answers.fit },
        risk: { hash: features().hashes.risk, answer: answers.risk },
      },
    });
  });

  it("AC1: both questions and features, or neither, is refused before any call", async () => {
    const { decide, call, model } = setup();
    const metered = model.metered(call);

    // @ts-expect-error -- a decision takes one of the two
    await expect(metered.decide({ state: "s" })).rejects.toThrow(/questions-xor-features()/u);
    await expect(
      // @ts-expect-error -- a decision takes one of the two
      metered.decide({ state: "s", features: features(), questions: { q: Decision.boolean("?") } }),
    ).rejects.toThrow(/questions-xor-features()/u);
    expect(decide).not.toHaveBeenCalled();
  });
});
