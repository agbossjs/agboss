/**
 * #1356 (shard `assembly-infra`): the rules on a provider's fallback and on the names of the listed providers
 * (`provider-mode-rules.ts`), called directly: each violation's code, exact message and node.
 */
import { describe, expect, it } from "vitest";
import {
  DecisionsDriver,
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  PromptCaching,
  Reasoning,
  type ModelProviderHandler,
  type ModelProviderResponse,
} from "../../src/models/index.js";
import type { DriverModelProviderOptions } from "../../src/models/model-provider.decorator.js";
import {
  providerFallbackViolations,
  providerPriceViolations,
  providerTimeoutViolations,
  providerNameViolations,
  providerRuleViolations,
} from "../../src/models/provider-mode-rules.js";
import { CircuitBreakerPolicy } from "../../src/models/circuit-breaker-policy.js";
import { minutes, seconds, usd } from "../../src/units/index.js";
import { MAX_TIMEOUT, timerProblemOf } from "../../src/units/timer-limits.js";
import { modelPricesProblemOf } from "../../src/models/cost.js";
import { answer } from "./transport/bedrock-provider.fixture.js";

const breaker = CircuitBreakerPolicy.fixed({
  failureThreshold: 1,
  failureWindow: minutes(1),
  openDuration: minutes(1),
});

const driven = (name: string): DriverModelProviderOptions => ({
  name,
  description: "A server",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://server.test/v1" }),
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  circuitBreakerPolicy: breaker,
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
});

class Handler implements ModelProviderHandler {
  complete(): Promise<ModelProviderResponse> {
    return Promise.resolve(answer("never"));
  }
}

const plain = (name: string) => ({
  name,
  description: "A transport",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  circuitBreakerPolicy: breaker,
});

class NotAProvider {
  readonly isStub = true;
}

@ModelProvider({ ...plain("lone-model-provider") })
class Lone extends Handler {}

// a fallback that is no provider at all
@ModelProvider({ ...plain("broken-model-provider"), fallback: NotAProvider })
class Broken extends Handler {}

@ModelProvider(driven("loop-a-model-provider"))
class LoopA {}
@ModelProvider({ ...driven("loop-c-model-provider"), fallback: LoopA })
class LoopC {}
@ModelProvider({ ...driven("loop-b-model-provider"), fallback: LoopC })
class LoopB {}
// closes the loop: A falls back to B, B to C, C back to A
ModelProvider({ ...driven("loop-a-model-provider"), fallback: LoopB })(LoopA);

@ModelProvider({ ...plain("chat-model-provider"), fallback: Lone })
class Chatty extends Handler {}

@ModelProvider({ ...driven("kind-a-model-provider"), fallback: Lone })
class DrivenWithTransportBackup {}

@ModelProvider({
  ...driven("same-model-provider"),
  driver: OpenAiCompatibleDriver({ baseUrl: "http://one.test/v1" }),
})
class SameOne {}
@ModelProvider({
  ...driven("same-model-provider"),
  driver: OpenAiCompatibleDriver({ baseUrl: "http://two.test/v1" }),
})
class SameTwo {}

const chatDriver = OpenAiCompatibleDriver({ baseUrl: "http://x.test/v1" });
const decidingDriver = DecisionsDriver({ baseUrl: "http://d.test" });

@ModelProvider({
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  driver: decidingDriver,
  model: "d/one",
})
class Decides {}

@ModelProvider({
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  driver: chatDriver,
  model: "x/1",
  fallback: Decides,
})
class ChatToDecisions {}

@ModelProvider({
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  driver: chatDriver,
  model: "x/2",
  fallback: SameOne,
})
class ChatToChat {}

@ModelProvider({ ...plain("transport-to-driven-model-provider"), fallback: SameOne })
class TransportToDriven extends Handler {}

@ModelProvider({
  ...plain("slow-model-provider"),
  timeout: seconds(MAX_TIMEOUT / 1000 + 1),
  maxStreamDuration: minutes(5),
})
class Slow extends Handler {}

@ModelProvider({
  ...plain("negative-model-provider"),
  cost: {
    kind: "from-prices",
    prices: { m: { inputPerMillion: -5 as never, outputPerMillion: usd(2) } },
  },
})
class Negative extends Handler {}

const SCOPE = "scope-application";

describe("#1356: providerFallbackViolations", () => {
  it("a provider with no fallback has none", () => {
    expect(providerFallbackViolations(SCOPE, [Lone])).toEqual([]);
    expect(providerFallbackViolations(SCOPE, undefined)).toEqual([]);
  });

  it("names a fallback that is no @ModelProvider class", () => {
    expect(providerFallbackViolations(SCOPE, [Broken])).toEqual([
      {
        code: "model-provider.fallback-cycle",
        message: "broken-model-provider (Broken) names a fallback that is no @ModelProvider class",
        nodes: [SCOPE],
      },
    ]);
  });

  it("names a chain that comes back to a provider it passed, once per provider of the loop", () => {
    expect(providerFallbackViolations(SCOPE, [LoopA])).toEqual([
      {
        code: "model-provider.fallback-cycle",
        message:
          "loop-a-model-provider (LoopA): its fallback chain comes back to loop-c-model-provider",
        nodes: [SCOPE],
      },
      expect.objectContaining({ code: "model-provider.fallback-cycle" }),
      expect.objectContaining({ code: "model-provider.fallback-cycle" }),
    ]);
  });

  it("a fallback of the other kind of provider is refused only when both have a kind", () => {
    expect(providerFallbackViolations(SCOPE, [DrivenWithTransportBackup])).toEqual([]);
    expect(providerFallbackViolations(SCOPE, [Chatty])).toEqual([]);
    expect(providerFallbackViolations(SCOPE, [ChatToChat])).toEqual([]);
    expect(providerFallbackViolations(SCOPE, [TransportToDriven])).toEqual([]);
    expect(providerFallbackViolations(SCOPE, [ChatToDecisions])).toEqual([
      {
        code: "model.incompatible-fallback-provider",
        message: `chat-to-decisions (ChatToDecisions) is a ${chatDriver.kind} provider and falls back to decides (Decides), a ${decidingDriver.kind} one`,
        nodes: [SCOPE],
      },
    ]);
  });
});

describe("#1356: providerNameViolations", () => {
  it("names two classes of one name, and passes distinct names", () => {
    expect(providerNameViolations(SCOPE, [SameOne, SameTwo, Lone])).toEqual([
      {
        code: "model.duplicate-provider-name",
        message:
          "same-model-provider names SameOne and SameTwo — each @ModelProvider needs its own name",
        nodes: [SCOPE],
      },
    ]);
    expect(providerNameViolations(SCOPE, [SameOne, Lone])).toEqual([]);
    expect(providerNameViolations(SCOPE, undefined)).toEqual([]);
  });

  it("the whole list of rules reaches the fallback rules", () => {
    expect(providerRuleViolations(SCOPE, [Broken]).map((one) => one.code)).toEqual([
      "model-provider.fallback-cycle",
    ]);
  });
});

describe("#1356: a timeout and a price are named with their provider and node", () => {
  it("timeout-invalid", () => {
    const problem = timerProblemOf("timeout", seconds(MAX_TIMEOUT / 1000 + 1), MAX_TIMEOUT);

    expect(problem).toBeDefined();
    expect(providerTimeoutViolations(SCOPE, [Slow, Lone])).toEqual([
      {
        code: "limits.timeout-invalid",
        message: `slow-model-provider (Slow): ${String(problem)}`,
        nodes: [SCOPE],
      },
    ]);
  });

  it("price-invalid", () => {
    const problem = modelPricesProblemOf({
      m: { inputPerMillion: -5 as never, outputPerMillion: usd(2) },
    });

    expect(problem).toBeDefined();
    expect(providerPriceViolations(SCOPE, [Negative, Lone])).toEqual([
      {
        code: "model.price-invalid",
        message: `negative-model-provider (Negative): ${String(problem)}`,
        nodes: [SCOPE],
      },
    ]);
  });
});
