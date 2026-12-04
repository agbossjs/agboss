import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { describe, expect, it } from "vitest";
import type { ResolvedModelSettings } from "../../src/config/types.js";
import { resolveSettings } from "../../src/llm/registry.js";
import { Reasoning, ReasoningEffort } from "../../src/models/index.js";
import { reasoningLabel, reasoningOfThinking } from "../../src/models/reasoning.js";
import { wireBodies } from "./gateway.js";
import { LocalModelProvider, TestOpenRouterProvider } from "./providers.fixture.js";

const kimi: ResolvedModelSettings = {
  model: "moonshotai/kimi-k2.6",
  modelProvider: "openrouter-model-provider",
  temperature: 0,
  maxTokens: 100,
};
const llama: ResolvedModelSettings = {
  model: "local/llama",
  modelProvider: "local-model-provider",
  temperature: 0,
  maxTokens: 100,
};

describe("AC6: reasoning — Reasoning.on({ budget, effort? }) | off() (#1462: no modelDecides)", () => {
  it("#1462: on needs a budget that is a positive whole number, an effort goes with it", () => {
    // @ts-expect-error -- the budget is required: thinking has a bound
    expect(() => Reasoning.on({})).toThrow(ConfigError.Reasoning);
    // plain JavaScript: an effort that is none of the levels, and no budget, is no bound
    expect(() => Reasoning.on({ effort: "lots" as never })).toThrow(
      /limits\.reasoning-unbounded/,
    );
    // an effort alone is a bound for a model whose maxTokens holds completion and thinking together
    expect(Reasoning.on({ effort: ReasoningEffort.Low })).toEqual({ kind: "on", effort: "low" });
    expect(reasoningLabel(Reasoning.on({ effort: ReasoningEffort.Low }))).toBe("on(effort low)");
    expect(() => Reasoning.on({ budget: { tokens: 0 } })).toThrow(ConfigError.Reasoning);
    expect(() => Reasoning.on({ budget: { tokens: 1.5 } })).toThrow(ConfigError.Reasoning);
    expect(Reasoning).not.toHaveProperty("modelDecides");
    expect(Reasoning.on({ effort: ReasoningEffort.High, budget: { tokens: 4000 } })).toEqual({
      kind: "on",
      effort: "high",
      budget: { tokens: 4000 },
    });
  });

  it("AC6: today's component thinking maps to a Reasoning without substitution", () => {
    expect(reasoningOfThinking("none")).toEqual(Reasoning.off());
    // @ts-expect-error -- "default" (the model decides) and the effort levels are gone: every thinking has a budget
    expect(() => reasoningOfThinking("minimal")).toThrow(ConfigError.Reasoning);
    expect(reasoningOfThinking({ budgetTokens: 2000 })).toEqual(
      Reasoning.on({ budget: { tokens: 2000 } }),
    );
    expect(reasoningOfThinking(Reasoning.off())).toEqual(Reasoning.off());
    expect(
      reasoningLabel(Reasoning.on({ effort: ReasoningEffort.High, budget: { tokens: 4000 } })),
    ).toBe("on(effort high, budget 4000 tokens)");
  });

  it("AC6: unset on the component = the provider's; set on the component or the defaults = an override", () => {
    const defaults = { temperature: 0, maxTokens: 1000 };

    expect(resolveSettings({ model: "a/b" }, defaults).reasoning).toBeUndefined();
    const thinking = { budgetTokens: 2000 };
    expect(resolveSettings({ model: "a/b" }, { ...defaults, thinking }).reasoning).toEqual(
      Reasoning.on({ budget: { tokens: 2000 } }),
    );
    expect(
      resolveSettings({ model: "a/b", thinking: "none" }, { ...defaults, thinking }).reasoning,
    ).toEqual(Reasoning.off());
  });

  it("AC6: the provider's value applies when the component sets none; the component's wins (OpenAI dialect)", async () => {
    const [fromProvider, overridden] = await wireBodies(
      [LocalModelProvider],
      [
        llama,
        {
          ...llama,
          reasoning: Reasoning.on({ effort: ReasoningEffort.High, budget: { tokens: 2000 } }),
        },
      ],
    );

    expect(fromProvider?.reasoning_effort).toBe("none");
    expect(overridden?.reasoning_effort).toBe("high");
  });

  it("AC6: OpenRouter's dialect — reasoning.effort and reasoning.max_tokens, thoughts excluded; none when the provider sets none", async () => {
    const bodies = await wireBodies(
      [TestOpenRouterProvider],
      [
        kimi,
        {
          ...kimi,
          reasoning: Reasoning.on({ effort: ReasoningEffort.Low, budget: { tokens: 2000 } }),
        },
        { ...kimi, reasoning: Reasoning.on({ budget: { tokens: 2000 } }) },
        { ...kimi, reasoning: Reasoning.off() },
      ],
    );

    expect(bodies.map((body) => body.reasoning)).toEqual([
      { effort: "none", exclude: true },
      { effort: "low", max_tokens: 2000, exclude: true },
      { max_tokens: 2000, exclude: true },
      { effort: "none", exclude: true },
    ]);
  });
});
