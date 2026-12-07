/**
 * #1462: what one model call can take at most — its output tokens (`maxTokens` plus a reasoning budget,
 * per attempt, over every attempt of every provider of the chain) and its time (the provider's `timeout`,
 * a stream's `maxStreamDuration`, retries with their waits, the fallback chain). The shard
 * `assembly-rules` mutates `call-bound.ts`.
 */
import { describe, expect, it } from "vitest";
import { callBoundOf, DECISIONS_MAX_OUTPUT_TOKENS } from "../../src/models/call-bound.js";
import { ModelKind } from "../../src/models/model-kind.js";
import {
  ModelProvider,
  DecisionsDriver,
  OpenAiCompatibleDriver,
  Reasoning,
  ReasoningEffort,
  RetryPolicy,
  ModelFailure,
} from "../../src/models/index.js";
import { directoryOf } from "../../src/models/workflow-models.js";
import type { ModelUse } from "../../src/models/uses.js";
import { minutes, seconds } from "../../src/units/index.js";
import { secret } from "../../src/environments/secret.js";
import { BackupModelProvider, TestOpenRouterProvider } from "./providers.fixture.js";

const chat = (provider: string, settings: ModelUse["settings"]): ModelUse => ({
  key: "agents.scout-agent",
  model: "m",
  purpose: ModelKind.Chat,
  modelProvider: provider,
  settings,
});

@ModelProvider({
  name: "decider-model-provider",
  description: "Decides",
  driver: DecisionsDriver({ baseUrl: "http://decider.test/v1", apiKey: secret("DECIDER_KEY") }),
  timeout: seconds(10),
})
class DeciderModelProvider {}

@ModelProvider({
  name: "thinker-model-provider",
  description: "Thinks",
  driver: OpenAiCompatibleDriver({
    baseUrl: "http://thinker.test/v1",
    apiKey: secret("THINKER_KEY"),
  }),
  timeout: seconds(10),
  maxStreamDuration: seconds(10),
  retryPolicy: RetryPolicy.fixed({
    maxAttempts: 2,
    delay: seconds(3),
    retryOn: [ModelFailure.Timeout],
  }),
  reasoning: Reasoning.on({ budget: { tokens: 2000 } }),
})
class ThinkerModelProvider {}

const directory = directoryOf([
  TestOpenRouterProvider,
  BackupModelProvider,
  DeciderModelProvider,
  ThinkerModelProvider,
]);

describe("#1462: the bound of one model call", () => {
  it("counts every attempt of the provider and then its fallback, waits between attempts included", () => {
    const bound = callBoundOf(
      chat("openrouter-model-provider", { model: "m", temperature: 0, maxTokens: 1000 }),
      directory,
    );

    // 3 attempts × 5 min (the stream's ceiling above the 2 min timeout) + 2 waits of 20 s, then the backup's 5 min
    expect(bound).toEqual({
      time: 3 * minutes(5) + 2 * seconds(20) + minutes(5),
      tokens: 4 * 1000,
      label: "3 × 5 min, fallback 1 × 5 min",
    });
  });

  it("adds the reasoning budget of the use, else the provider's, to every attempt", () => {
    const own = callBoundOf(
      chat("backup-model-provider", {
        model: "m",
        temperature: 0,
        maxTokens: 1000,
        reasoning: Reasoning.on({ budget: { tokens: 500 } }),
      }),
      directory,
    );
    const inherited = callBoundOf(
      chat("thinker-model-provider", { model: "m", temperature: 0, maxTokens: 1000 }),
      directory,
    );

    expect(own?.tokens).toBe(1500);
    expect(inherited).toMatchObject({ tokens: 2 * 3000, time: 2 * seconds(10) + seconds(3) });
  });

  it("counts only maxTokens for an effort alone: it already bounds completion and thinking together", () => {
    const bound = callBoundOf(
      chat("backup-model-provider", {
        model: "m",
        temperature: 0,
        maxTokens: 1000,
        reasoning: Reasoning.on({ effort: ReasoningEffort.Low }),
      }),
      directory,
    );

    expect(bound?.tokens).toBe(1000);
  });

  it("gives a decisions model its small fixed output and no reasoning", () => {
    const bound = callBoundOf(
      {
        key: "routers.main-router",
        model: "m",
        purpose: ModelKind.Decisions,
        modelProvider: "decider-model-provider",
      },
      directory,
    );

    expect(bound).toEqual({
      time: seconds(10),
      tokens: DECISIONS_MAX_OUTPUT_TOKENS,
      label: "1 × 10 s",
    });
  });

  it("is unknown for a use with no provider, an unlisted one, or a chat use with no maxTokens", () => {
    expect(
      callBoundOf(
        { ...chat("x", { model: "m", temperature: 0, maxTokens: 1 }), modelProvider: undefined },
        directory,
      ),
    ).toBeUndefined();
    expect(
      callBoundOf(chat("unlisted", { model: "m", temperature: 0, maxTokens: 1 }), directory),
    ).toBeUndefined();
    expect(
      callBoundOf(
        chat("backup-model-provider", { model: "m", temperature: 0, maxTokens: undefined }),
        directory,
      ),
    ).toBeUndefined();
  });
});
