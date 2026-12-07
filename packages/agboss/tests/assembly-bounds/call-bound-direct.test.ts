/** #1462 — the bound of one model call where the declarations are odd: a fallback chain that loops, a reasoning that is off. */
import { describe, expect, it } from "vitest";
import { secret } from "../../src/environments/secret.js";
import { callBoundOf } from "../../src/models/call-bound.js";
import {
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  PromptCaching,
  Reasoning,
} from "../../src/models/index.js";
import { ModelKind } from "../../src/models/model-kind.js";
import { directoryOf } from "../../src/models/workflow-models.js";
import type { ModelUse } from "../../src/models/uses.js";
import { minutes, seconds } from "../../src/units/index.js";

@ModelProvider({
  name: "loop-a-model-provider",
  description: "A",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://a.test/v1", apiKey: secret("A_KEY") }),
  timeout: seconds(10),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  // read when the chain is walked, so that A can name B, which is declared after it
  fallback: {
    get provider() {
      return LoopB;
    },
  },
})
class LoopA {}

@ModelProvider({
  name: "loop-b-model-provider",
  description: "B",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://b.test/v1", apiKey: secret("B_KEY") }),
  timeout: seconds(20),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  fallback: LoopA,
})
class LoopB {}

const directory = directoryOf([LoopA, LoopB]);
const use = (provider: string, settings: object): ModelUse => ({
  key: "agents.scout-agent",
  model: "m",
  purpose: ModelKind.Chat,
  modelProvider: provider,
  settings: settings as ModelUse["settings"],
});

describe("#1462: the bound of a call", () => {
  it("counts each provider of a fallback chain once, though the chain comes back to where it began", () => {
    // A falls back to B and B to A: A, B, then A again, which is not counted twice
    expect(
      callBoundOf(use("loop-a-model-provider", { model: "m", maxTokens: 100 }), directory),
    ).toEqual({
      time: 2 * minutes(5),
      tokens: 2 * 100,
      label: "1 × 5 min, fallback 1 × 5 min",
    });
  });

  it("adds a budget only to a reasoning that is on, whatever else it carries", () => {
    const off = { kind: "off", budget: { tokens: 700 } } as never;
    expect(
      callBoundOf(
        use("loop-a-model-provider", { model: "m", maxTokens: 100, reasoning: off }),
        directory,
      )?.tokens,
    ).toBe(2 * 100);
    const on = { kind: "on", budget: { tokens: 700 } } as never;
    expect(
      callBoundOf(
        use("loop-a-model-provider", { model: "m", maxTokens: 100, reasoning: on }),
        directory,
      )?.tokens,
    ).toBe(2 * 800);
  });
});
