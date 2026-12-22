/**
 * #1703 (Spec answers 2): a workflow's gateway lets a decision over a feature set through only when the workflow
 * declares the set — a pick of a declared set is declared, a parent's list is not inherited, ad hoc questions are
 * not affected.
 */
import { describe, expect, it, vi } from "vitest";
import { CostSource, ZERO_USAGE } from "../../src/finops/usage.js";
import type { DecisionOutcome } from "../../src/llm/decision-response.js";
import { DecisionError } from "../../src/core/error-families/decision-errors.js";
import { Decision } from "../../src/llm/decisions.js";
import { usd } from "../../src/units/index.js";
import { declaredFeaturesGateway } from "../../src/llm/features/declared-gateway.js";
import { questionsOf } from "../../src/llm/features/feature-request.js";
import { defineFeatures, joinFeatures } from "../../src/llm/features/feature-set.js";
import type { DecideSpec, ModelGateway } from "../../src/llm/gateway.js";
import { memo } from "../helpers/memo.js";

const makeTone = () =>
  defineFeatures({
    name: "tone",
    features: { a: Decision.boolean("a?"), b: Decision.boolean("b?") },
  });
const tone = memo(makeTone);
const makeOther = () => defineFeatures({ features: { c: Decision.boolean("c?") } });
const other = memo(makeOther);

const outcome: DecisionOutcome = {
  answers: {},
  usage: {
    caller: "judge:j",
    model: "m",
    provider: "p",
    ...ZERO_USAGE,
    costUsd: usd(0),
    costSource: CostSource.Api,
  },
};

const gatewayOf = () => {
  const decide = vi.fn((_spec: DecideSpec) => Promise.resolve(outcome));
  const gateway: ModelGateway = { decide, chatModel: vi.fn(), routeTo: vi.fn() };
  return { decide, gateway };
};
const specOf = (features: Parameters<typeof questionsOf>[0]): DecideSpec => ({
  caller: "judge:j",
  model: "m",
  request: questionsOf(features),
});

describe("#1703: declaredFeaturesGateway", () => {
  it("a declared set, a pick of it and ad hoc questions go through", async () => {
    const { decide, gateway } = gatewayOf();
    const guarded = declaredFeaturesGateway(gateway, [tone()]);

    await guarded.decide?.(specOf({ state: "x", features: tone() }));
    await guarded.decide?.(specOf({ state: "x", features: tone().pick({ ids: ["a"] }) }));
    await guarded.decide?.(specOf({ state: "x", questions: { q: Decision.boolean("?") } }));

    expect(decide).toHaveBeenCalledTimes(3);
  });

  it("a set that is not declared is [feature-set.not-declared], no request made", async () => {
    const { decide, gateway } = gatewayOf();

    const rest =
      "which its workflow does not declare — list it in @Workflow({ features }) (every workflow, a child too, declares its own)";
    const refused = declaredFeaturesGateway(gateway, [tone()]).decide?.(
      specOf({ state: "x", features: other() }),
    );
    await expect(refused).rejects.toThrow(DecisionError.InvalidRequest);
    // an unnamed set is told by the first 12 characters of its version
    await expect(refused).rejects.toThrow(
      `[feature-set.not-declared] judge:j asked the feature set ${other().origin.slice(0, 12)}, ${rest}`,
    );
    await expect(
      declaredFeaturesGateway(gateway, undefined).decide?.(
        specOf({ state: "x", features: tone() }),
      ),
    ).rejects.toThrow(`[feature-set.not-declared] judge:j asked the feature set tone, ${rest}`);
    expect(decide).not.toHaveBeenCalled();
  });

  it("a joined set is declared as the join, not through its parts", async () => {
    const { gateway } = gatewayOf();
    const all = joinFeatures(tone(), other());

    await expect(
      declaredFeaturesGateway(gateway, [all]).decide?.(
        specOf({ state: "x", features: all.pick({ ids: ["a", "c"] }) }),
      ),
    ).resolves.toBeDefined();
    await expect(
      declaredFeaturesGateway(gateway, [all]).decide?.(specOf({ state: "x", features: tone() })),
    ).rejects.toThrow(/not-declared/u);
  });

  it("a gateway that decides nothing is left as it is", () => {
    const bare: ModelGateway = { chatModel: vi.fn(), routeTo: vi.fn() };
    expect(declaredFeaturesGateway(bare, [tone()])).toBe(bare);
  });
});
