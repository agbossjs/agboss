/**
 * #1518: what Gemini models support — from their names, with no network: the same checks on AI Studio and
 * on Vertex — and how `Reasoning` and `PromptCaching` meet them.
 */
import { describe, expect, it } from "vitest";
import {
  geminiCapabilitiesOf,
  geminiVersionOf,
  modelIdOf,
  reasoningSupportOf,
} from "../../../src/models/gemini/gemini-capabilities.js";
import { thinkingOf } from "../../../src/models/gemini/gemini-thinking.js";
import { AUTO_PROMPT_CACHING, PromptCaching } from "../../../src/models/prompt-caching.js";
import { Reasoning, ReasoningEffort } from "../../../src/models/reasoning.js";
import { settingProblems } from "../../../src/models/setting-problems.js";
import type { ModelUse } from "../../../src/models/uses.js";
import { ModelKind } from "../../../src/models/model-kind.js";

const use = (model: string): ModelUse => ({
  key: "agents.scout",
  model,
  purpose: ModelKind.Chat,
  settings: { temperature: 0.2, maxTokens: 100 } as never,
});

describe("#1518: the capabilities of a Gemini model", () => {
  it.each([
    ["gemini-2.5-flash", 2.5],
    ["models/gemini-2.5-pro", 2.5],
    ["gemini-3-pro-preview", 3],
    ["gemini-3.1-flash", 3.1],
    ["gemini-2.0-flash", 2],
    ["gemini-1.5-pro-002", 1.5],
    ["gemini-2.5-flash-lite", 2.5],
  ])("%s is a chat model of version %s", (model, version) => {
    expect(geminiVersionOf(model)).toBe(version);
  });

  it.each([
    "gemini-embedding-001",
    "gemini-2.5-flash-preview-tts",
    "gemini-live-2.5-flash",
    "gemini-2.5-flash-image",
    "gemini-2.5-flash-native-audio",
    "gemma-3",
    "gpt-5",
    "gemini-pro",
  ])("%s is no chat model: no capabilities, so model.unknown-model", (model) => {
    expect(geminiVersionOf(model)).toBeUndefined();
    expect(geminiCapabilitiesOf(model)).toBeUndefined();
  });

  it("a name loses its models/ prefix, only at the front", () => {
    expect(modelIdOf("models/gemini-2.5-flash")).toBe("gemini-2.5-flash");
    expect(modelIdOf("x/models/gemini-2.5-flash")).toBe("x/models/gemini-2.5-flash");
  });

  it("the parameters have the canonical names, never the wire's maxOutputTokens; every input kind is read", () => {
    const capabilities = geminiCapabilitiesOf("gemini-2.5-flash");

    expect(capabilities?.parameters).toEqual(["temperature", "max_tokens"]);
    expect(capabilities?.inputs).toEqual(["text", "image", "file", "audio", "video"]);
    expect(capabilities?.promptCaching).toEqual({
      supported: false,
      retentions: [],
      cachedParts: [],
    });
  });

  it("Gemini 3 thinks by level and cannot stop; 2.5 by budget, Flash can stop and Pro cannot; older ones do not think", () => {
    expect(reasoningSupportOf("gemini-3-pro", 3)).toEqual({
      supported: true,
      efforts: [
        ReasoningEffort.Minimal,
        ReasoningEffort.Low,
        ReasoningEffort.Medium,
        ReasoningEffort.High,
      ],
      budget: false,
      effortWithBudget: false,
      canTurnOff: false,
    });
    expect(reasoningSupportOf("gemini-2.5-flash", 2.5)).toMatchObject({
      budget: true,
      efforts: [],
      canTurnOff: true,
    });
    expect(reasoningSupportOf("gemini-2.5-pro", 2.5)).toMatchObject({
      budget: true,
      canTurnOff: false,
    });
    expect(reasoningSupportOf("models/gemini-2.5-pro", 2.5)).toMatchObject({ canTurnOff: false });
    expect(reasoningSupportOf("gemini-2.0-flash", 2)).toEqual({
      supported: false,
      efforts: [],
      budget: false,
      effortWithBudget: false,
      canTurnOff: true,
    });
    expect(reasoningSupportOf("gemini-2.5-flash", 2.4).supported).toBe(false);
  });
});

describe("#1518: the thinking of a request", () => {
  it("a budget is thinkingBudget and is counted on top of maxTokens", () => {
    expect(thinkingOf(Reasoning.on({ budget: { tokens: 2048 } }), "gemini-2.5-flash")).toEqual({
      thinkingConfig: { thinkingBudget: 2048 },
      extraOutputTokens: 2048,
    });
  });

  it("an effort on Gemini 3 is thinkingLevel and shares maxTokens with the answer", () => {
    expect(
      thinkingOf(Reasoning.on({ effort: ReasoningEffort.Low }), "gemini-3-pro-preview"),
    ).toEqual({
      thinkingConfig: { thinkingLevel: "low" },
      extraOutputTokens: 0,
    });
  });

  it("off is a budget of 0 on a model that can stop, nothing on one that does not think", () => {
    expect(thinkingOf(Reasoning.off(), "gemini-2.5-flash")).toEqual({
      thinkingConfig: { thinkingBudget: 0 },
      extraOutputTokens: 0,
    });
    expect(thinkingOf(Reasoning.off(), "gemini-2.0-flash")).toEqual({ extraOutputTokens: 0 });
  });

  it.each([
    [Reasoning.off(), "gemini-2.5-pro", "Reasoning.off(): its thinking is mandatory"],
    [Reasoning.off(), "gemini-3-pro-preview", "Reasoning.off(): its thinking is mandatory"],
    [
      Reasoning.on({ budget: { tokens: 10 } }),
      "gemini-2.0-flash",
      "Reasoning.on(…): it does not think",
    ],
    [
      Reasoning.on({ budget: { tokens: 10 } }),
      "gemini-3-pro-preview",
      "a thinking budget with that effort",
    ],
    [
      Reasoning.on({ budget: { tokens: 10 }, effort: ReasoningEffort.Low }),
      "gemini-2.5-flash",
      "a thinking budget with that effort",
    ],
    [Reasoning.on({ effort: ReasoningEffort.Low }), "gemini-2.5-flash", "the thinking effort low"],
    [
      Reasoning.on({ effort: ReasoningEffort.ExtraHigh }),
      "gemini-3-pro",
      "the thinking effort xhigh",
    ],
  ])("%j on %s is refused: %s", (reasoning, model, reason) => {
    expect(() => thinkingOf(reasoning, model)).toThrow(`${model} cannot take ${reason}`);
  });
});

describe("#1518: explicit prompt caching on a model that has none to set", () => {
  const capabilities = geminiCapabilitiesOf("gemini-2.5-flash");
  const problems = (caching: ReturnType<typeof PromptCaching.on>) =>
    settingProblems(
      use("gemini-2.5-flash"),
      { reasoning: Reasoning.off(), promptCaching: caching },
      capabilities ?? { model: "gemini-2.5-flash" },
    );

  it("PromptCaching.on(…) on purpose is model.unsupported-setting", () => {
    expect(problems(PromptCaching.on())).toEqual([
      {
        code: "model.unsupported-setting",
        key: "agents.scout.cache",
        value: "on (5m; system-prompt, tools, history)",
        model: "gemini-2.5-flash",
        supported: "no settable prompt caching",
      },
    ]);
  });

  it("the provider's automatic caching and off stay silent: where it is not supported, none is made", () => {
    expect(problems(AUTO_PROMPT_CACHING)).toEqual([]);
    expect(problems(PromptCaching.off())).toEqual([]);
  });

  it("a model that does not say what it caches is not checked", () => {
    expect(
      settingProblems(
        use("x"),
        { reasoning: Reasoning.off(), promptCaching: PromptCaching.on() },
        { model: "x" },
      ),
    ).toEqual([]);
  });
});

describe("#1518: where a model's name is read", () => {
  it.each([
    ["gemini-10-flash", 10],
    ["gemini-2.10-flash", 2.1],
    ["gemini-2.5", 2.5],
    ["gemini-3", 3],
  ])("%s is version %s", (model, version) => {
    expect(geminiVersionOf(model)).toBe(version);
  });

  it.each([
    "xgemini-2.5-flash",
    "my-gemini-2.5-flash",
    "gemini-2.5flash",
    "gemini-.5-flash",
    "gemini-x-flash",
    "gemini-",
  ])("%s is no Gemini chat model", (model) => {
    expect(geminiVersionOf(model)).toBeUndefined();
  });

  it("each family says all it supports, and what it does not", () => {
    expect(reasoningSupportOf("gemini-3-pro", 3)).toStrictEqual({
      supported: true,
      efforts: ["minimal", "low", "medium", "high"],
      budget: false,
      effortWithBudget: false,
      canTurnOff: false,
    });
    expect(reasoningSupportOf("gemini-2.5-flash", 2.5)).toStrictEqual({
      supported: true,
      efforts: [],
      budget: true,
      effortWithBudget: false,
      canTurnOff: true,
    });
    expect(reasoningSupportOf("models/gemini-2.5-pro", 2.5).canTurnOff).toBe(false);
    expect(reasoningSupportOf("gemini-2.0-flash", 2)).toStrictEqual({
      supported: false,
      efforts: [],
      budget: false,
      effortWithBudget: false,
      canTurnOff: true,
    });
  });
});
