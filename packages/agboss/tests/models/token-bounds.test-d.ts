import { describe, expectTypeOf, it } from "vitest";
import type { AgentOptions } from "../../src/flow/decorators/agent.js";
import type { ModelDefaults } from "../../src/flow/decorators/workflow.js";
import type { SummaryMaxTokens } from "../../src/memory/memory.decorator.js";
import { Reasoning, type ReasoningBudget } from "../../src/models/index.js";

describe("#1462: what bounds a model call", () => {
  it("an output ceiling is a whole number: no TokenLimit, no model's maximum", () => {
    expectTypeOf<NonNullable<ModelDefaults["maxTokens"]>>().toEqualTypeOf<number>();
    expectTypeOf<NonNullable<AgentOptions["maxTokens"]>>().toEqualTypeOf<number>();
    expectTypeOf<SummaryMaxTokens>().toEqualTypeOf<number>();
    expectTypeOf<typeof import("../../src/index.js")>().not.toHaveProperty("TokenLimit");
    // @ts-expect-error -- "max" (TokenLimit.ModelMax) is gone: a ceiling is a number
    const bad: ModelDefaults = { maxTokens: "max" };
    expectTypeOf(bad).toExtend<ModelDefaults>();
  });

  it("thinking is off, or on with a budget: Reasoning.modelDecides() is gone", () => {
    expectTypeOf(Reasoning).not.toHaveProperty("modelDecides");
    expectTypeOf<Parameters<typeof Reasoning.on>[0]>().toEqualTypeOf<{
      readonly effort?: import("../../src/models/index.js").ReasoningEffort;
      readonly budget: ReasoningBudget;
    }>();
    // @ts-expect-error -- the budget is required
    Reasoning.on({});
    expectTypeOf<ReturnType<typeof Reasoning.off>>().toEqualTypeOf<Reasoning>();
  });
});
