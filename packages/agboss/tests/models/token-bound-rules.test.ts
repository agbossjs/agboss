import { describe, expect, it } from "vitest";
import type { AgentsConfigOf } from "../../src/config/types.js";
import { cascadedSettings, resolveSettings } from "../../src/llm/registry.js";
import {
  configBoundViolations,
  maxTokensRequiredViolations,
} from "../../src/models/token-bound-rules.js";
import { ModelKind } from "../../src/models/model-kind.js";
import { modelUsesOf } from "../../src/models/uses.js";
import { testConfig, type TestAgent } from "../helpers.js";

/**
 * #1462, decision 83: a model call's output ceiling comes through the cascade with no built-in value
 * (`[limits.max-tokens-required]`, `[limits.max-tokens-invalid]`) and its thinking has a bound
 * (`[limits.reasoning-unbounded]`).
 */

const withDefaults = (maxTokens: number | undefined): AgentsConfigOf<TestAgent> => ({
  ...testConfig,
  defaults: {
    ...testConfig.defaults,
    models: { temperature: 0, ...(maxTokens === undefined ? {} : { maxTokens }) },
  },
});

describe("#1462: [limits.max-tokens-required]", () => {
  it("an agent with no ceiling of its own and no default is refused, naming it", () => {
    const config = withDefaults(undefined);

    const found = maxTokensRequiredViolations(config, modelUsesOf(config, []));

    expect(found.map(({ code }) => code)).toEqual([
      "limits.max-tokens-required",
      "limits.max-tokens-required",
    ]);
    expect(found[0]?.message).toContain("agents.alpha = test/alpha: no maxTokens");
    expect(found[0]?.message).toContain("@Workflow({ defaults: { models: { maxTokens:");
    expect(found[0]?.message).toContain("@Application({ defaults: { models: { maxTokens:");
  });

  it("the default, or the component's own, satisfies it", () => {
    const config = withDefaults(2048);
    expect(maxTokensRequiredViolations(config, modelUsesOf(config, []))).toEqual([]);

    const own = withDefaults(undefined);
    const owned = {
      ...own,
      agents: {
        alpha: { ...own.agents.alpha, maxTokens: 100 },
        beta: { ...own.agents.beta, maxTokens: 200 },
      },
    };
    expect(maxTokensRequiredViolations(owned, modelUsesOf(owned, []))).toEqual([]);
  });

  it("a model router with no ceiling anywhere is refused: it takes the default only", () => {
    const config = withDefaults(undefined);
    const uses = modelUsesOf({ ...config, agents: {} }, [
      { name: "main-router", model: "vendor/chat", modelKind: ModelKind.Chat },
    ]);

    expect(maxTokensRequiredViolations(config, uses).map(({ message }) => message)).toEqual([
      expect.stringContaining("routers.main-router = vendor/chat: no maxTokens"),
    ]);
  });

  it("a decisions model needs none: it answers in a few tokens", () => {
    const config = withDefaults(undefined);
    const uses = modelUsesOf({ ...config, agents: {} }, [
      { name: "main-router", model: "typesafe/jev-1.13", modelKind: ModelKind.Decisions },
    ]);

    expect(maxTokensRequiredViolations(config, uses)).toEqual([]);
  });

  it("the settings of one call refuse to resolve with no ceiling: never a call with none", () => {
    expect(cascadedSettings({ model: "a/b" }, { temperature: 0 }).maxTokens).toBeUndefined();
    expect(() => resolveSettings({ model: "a/b" }, { temperature: 0 })).toThrow(
      /limits\.max-tokens-required/,
    );
    expect(resolveSettings({ model: "a/b" }, { temperature: 0, maxTokens: 7 }).maxTokens).toBe(7);
  });
});

describe("#1462: [limits.max-tokens-invalid] and [limits.reasoning-unbounded]", () => {
  it.each([
    ["0", 0, "0"],
    ["a negative number", -5, "-5"],
    ["a fraction", 1.5, "1.5"],
    ["NaN", Number.NaN, "NaN"],
    ["Infinity", Number.POSITIVE_INFINITY, "Infinity"],
  ])("a default of %s is refused", (_kind, value) => {
    const found = configBoundViolations(withDefaults(value));

    expect(found.map(({ code }) => code)).toEqual(["limits.max-tokens-invalid"]);
    expect(found[0]?.message).toContain("defaults.models: maxTokens is");
    expect(found[0]?.message).toContain(shown(value));
  });

  it("an agent's own invalid ceiling is refused with the agent", () => {
    const config = withDefaults(100);
    const bad = {
      ...config,
      agents: { ...config.agents, alpha: { ...config.agents.alpha, maxTokens: 0 } },
    };

    expect(configBoundViolations(bad).map(({ message }) => message)).toEqual([
      expect.stringContaining("agents.alpha: maxTokens is 0"),
    ]);
  });

  it("a reasoning that leaves the thinking to the model, or has no whole budget, is unbounded", () => {
    const config = withDefaults(100);
    const reasoned = (thinking: unknown) =>
      configBoundViolations({
        ...config,
        defaults: {
          ...config.defaults,
          models: { ...config.defaults.models, thinking: thinking as never },
        },
      }).map(({ code }) => code);

    expect(reasoned({ kind: "model-decides" })).toEqual(["limits.reasoning-unbounded"]);
    // an effort alone is a bound (maxTokens holds completion and thinking together); neither is none
    expect(reasoned({ kind: "on", effort: "low" })).toEqual([]);
    expect(reasoned({ kind: "on" })).toEqual(["limits.reasoning-unbounded"]);
    expect(reasoned({ kind: "on", budget: { tokens: 1.5 } })).toEqual([
      "limits.reasoning-unbounded",
    ]);
    expect(reasoned({ kind: "on", budget: { tokens: 2000 } })).toEqual([]);
    expect(reasoned({ kind: "off" })).toEqual([]);
    expect(reasoned("none")).toEqual([]);
  });
});

function shown(value: number): string {
  return String(value);
}
