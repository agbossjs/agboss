/**
 * #1703 (Spec answers 2): a workflow's gateway lets a decision over a feature set through only when the workflow
 * declares the set — a pick of a declared set is declared, a parent's list is not inherited, ad hoc questions are
 * not affected.
 */
import { describe, expect, it, vi } from "vitest";
import { Decision } from "../../src/llm/decisions.js";
import { declaredFeaturesGateway } from "../../src/llm/features/declared-gateway.js";
import { questionsOf } from "../../src/llm/features/feature-request.js";
import { defineFeatures, joinFeatures } from "../../src/llm/features/feature-set.js";
import type { DecideSpec, ModelGateway } from "../../src/llm/gateway.js";

const tone = defineFeatures({
  name: "tone",
  features: { a: Decision.boolean("a?"), b: Decision.boolean("b?") },
});
const other = defineFeatures({ features: { c: Decision.boolean("c?") } });

const gatewayOf = () => {
  const decide = vi.fn((_spec: DecideSpec) => Promise.resolve({ answers: {}, usage: {} as never }));
  return {
    decide,
    gateway: { decide, chatModel: vi.fn(), routeTo: vi.fn() } as unknown as ModelGateway,
  };
};
const specOf = (features: Parameters<typeof questionsOf>[0]): DecideSpec => ({
  caller: "judge:j",
  model: "m",
  request: questionsOf(features),
});

describe("#1703: declaredFeaturesGateway", () => {
  it("a declared set, a pick of it and ad hoc questions go through", async () => {
    const { decide, gateway } = gatewayOf();
    const guarded = declaredFeaturesGateway(gateway, [tone]);

    await guarded.decide?.(specOf({ state: "x", features: tone }));
    await guarded.decide?.(specOf({ state: "x", features: tone.pick({ ids: ["a"] }) }));
    await guarded.decide?.(specOf({ state: "x", questions: { q: Decision.boolean("?") } }));

    expect(decide).toHaveBeenCalledTimes(3);
  });

  it("a set that is not declared is [feature-set.not-declared], no request made", async () => {
    const { decide, gateway } = gatewayOf();

    await expect(
      declaredFeaturesGateway(gateway, [tone]).decide?.(specOf({ state: "x", features: other })),
    ).rejects.toThrow(/\[feature-set\.not-declared\] judge:j asked the feature set/u);
    await expect(
      declaredFeaturesGateway(gateway, undefined).decide?.(specOf({ state: "x", features: tone })),
    ).rejects.toThrow(/not-declared/u);
    expect(decide).not.toHaveBeenCalled();
  });

  it("a joined set is declared as the join, not through its parts", async () => {
    const { gateway } = gatewayOf();
    const all = joinFeatures(tone, other);

    await expect(
      declaredFeaturesGateway(gateway, [all]).decide?.(
        specOf({ state: "x", features: all.pick({ ids: ["a", "c"] }) }),
      ),
    ).resolves.toBeDefined();
    await expect(
      declaredFeaturesGateway(gateway, [all]).decide?.(specOf({ state: "x", features: tone })),
    ).rejects.toThrow(/not-declared/u);
  });

  it("a gateway that decides nothing is left as it is", () => {
    const bare = { chatModel: vi.fn(), routeTo: vi.fn() } as unknown as ModelGateway;
    expect(declaredFeaturesGateway(bare, [tone])).toBe(bare);
  });
});
