/**
 * Review 0.1.4 L1: an application whose model caches for an hour names the price of those writes when it starts, for
 * the provider asked and for each of its fallbacks that can write them.
 */
import { describe, expect, it } from "vitest";
import { checkModelUses } from "../../src/models/check.js";
import {
  AnthropicDriver,
  CacheRetention,
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  PromptCaching,
} from "../../src/models/index.js";
import { ModelKind } from "../../src/models/model-kind.js";
import type { ModelProviderType } from "../../src/models/model-provider.decorator.js";
import type { ProviderFetch } from "../../src/models/resilient-fetch.js";
import { ModelProviderDirectory } from "../../src/models/resolve.js";
import type { ModelUse } from "../../src/models/uses.js";
import { secret } from "../../src/environments/secret.js";
import { seconds, usd } from "../../src/units/index.js";

const KEY = secret("HOUR_KEY");
const PRICE = { inputPerMillion: usd(1), outputPerMillion: usd(2) };
const WITH_HOUR = { ...PRICE, cacheWrite1hPerMillion: usd(2) };
const common = { timeout: seconds(5), maxStreamDuration: seconds(9) };
const hour = PromptCaching.on({ retention: CacheRetention.OneHour });
const anthropic = AnthropicDriver({ apiKey: KEY });

@ModelProvider({
  ...common,
  name: "hour-unpriced",
  driver: anthropic,
  cost: ModelCost.fromPrices({ "claude-1": PRICE }),
  promptCaching: hour,
})
class Unpriced {}

@ModelProvider({
  ...common,
  name: "hour-no-hour",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://compatible.test/v1", apiKey: KEY }),
  cost: ModelCost.fromPrices({ "claude-1": PRICE }),
})
class CannotWrite {}

@ModelProvider({
  ...common,
  name: "hour-first",
  driver: anthropic,
  cost: ModelCost.fromPrices({ "claude-1": WITH_HOUR }),
  promptCaching: hour,
  fallback: { provider: Unpriced },
})
class First {}

@ModelProvider({
  ...common,
  name: "hour-first-plain",
  driver: anthropic,
  cost: ModelCost.fromPrices({ "claude-1": WITH_HOUR }),
  promptCaching: hour,
  fallback: { provider: CannotWrite },
})
class FirstWithPlainFallback {}

const send: ProviderFetch = () =>
  Promise.resolve(Response.json({ data: [{ id: "claude-1" }], has_more: false }));

const problemsOf = (modelProvider: string, over: Partial<ModelUse["settings"]> = {}) =>
  checkModelUses(
    [
      {
        key: "agents.writer",
        model: "claude-1",
        modelProvider,
        purpose: ModelKind.Chat,
        settings: { model: "claude-1", maxTokens: 100, ...over },
      },
    ],
    ModelProviderDirectory.of([
      Unpriced,
      First,
      FirstWithPlainFallback,
    ] as readonly ModelProviderType[]),
    { env: {}, send },
  );
const refusalOf = (provider: string) => ({
  code: "model.no-price",
  key: "agents.writer",
  value: "claude-1",
  model: "claude-1",
  supported: `${provider} has no cacheWrite1hPerMillion for claude-1, which caches for an hour`,
});

describe("review 0.1.4 L1: the price of an hour's cache writes at the start", () => {
  it("is asked of the provider a use names", async () => {
    expect(await problemsOf("hour-unpriced")).toEqual([refusalOf("hour-unpriced")]);
  });

  it("is asked of a fallback in the same words, the primary's being there", async () => {
    expect(await problemsOf("hour-first")).toEqual([refusalOf("hour-unpriced")]);
  });

  it("is not asked of a fallback that never writes for an hour", async () => {
    expect(await problemsOf("hour-first-plain")).toEqual([]);
  });

  it("is not asked of a use that keeps its cache for less, or has none", async () => {
    expect(await problemsOf("hour-unpriced", { promptCaching: PromptCaching.on() })).toEqual([]);
    expect(await problemsOf("hour-unpriced", { promptCaching: PromptCaching.off() })).toEqual([]);
  });
});
