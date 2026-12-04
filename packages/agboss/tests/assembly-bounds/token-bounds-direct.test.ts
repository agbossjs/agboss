/**
 * #1462 — the bounds of what one model call may produce, in the words they report and for every place a config sets
 * them: the defaults, an agent and its files, a memory's model, a judge, a provider.
 */
import { describe, expect, it } from "vitest";
import type { AgentsConfigOf } from "../../src/config/types.js";
import { secret } from "../../src/environments/secret.js";
import {
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  PromptCaching,
  Reasoning,
} from "../../src/models/index.js";
import { ModelKind } from "../../src/models/model-kind.js";
import type { ModelProviderType } from "../../src/models/model-provider.decorator.js";
import type { ModelUse } from "../../src/models/uses.js";
import {
  configBoundViolations,
  maxTokensMissing,
  maxTokensRequiredViolations,
  providerReasoningViolations,
} from "../../src/models/token-bound-rules.js";
import { minutes, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const UNBOUNDED = (where: string, problem: string): string =>
  `${where}: its reasoning ${problem} — Reasoning.off() or Reasoning.on({ budget: { tokens: 2048 } }) or Reasoning.on({ effort }): thinking is paid in tokens and has a bound`;

const configOf = (parts: {
  defaults?: object;
  agents?: object;
  memories?: object;
  judges?: object;
}): AgentsConfigOf<string> =>
  asFixture<AgentsConfigOf<string>>({
    name: "w-workflow",
    defaults: { models: {}, ...parts.defaults },
    agents: parts.agents ?? {},
    ...(parts.memories === undefined ? {} : { memories: parts.memories }),
    ...(parts.judges === undefined ? {} : { judges: parts.judges }),
  });

const found = (config: AgentsConfigOf<string>) =>
  configBoundViolations(config).map(({ code, message, nodes }) => ({ code, message, nodes }));

describe("the bounds a config sets", () => {
  it("names a maxTokens that is no whole number from 1 wherever it is set, by the place", () => {
    const invalid = (where: string, shown: string) => ({
      code: "limits.max-tokens-invalid",
      message: `w-workflow ${where}: maxTokens is ${shown}, not a whole number of tokens from 1`,
      nodes: ["w-workflow"],
    });
    expect(
      found(
        configOf({
          defaults: { models: { maxTokens: 0 } },
          agents: {
            a: { maxTokens: 1.5, files: { transcriptionMaxTokens: -1 } },
            ok: { maxTokens: 10, files: { transcriptionMaxTokens: 5 } },
            bare: {},
          },
          memories: { m: { model: { maxTokens: 0 } }, none: {} },
          judges: { j: { maxTokens: -2 } },
        }),
      ),
    ).toEqual([
      invalid("defaults.models", "0"),
      invalid("agents.a", "1.5"),
      invalid("memories.m", "0"),
      invalid("judges.j", "-2"),
      invalid("agents.a.files", "-1"),
    ]);
  });

  it("is quiet about a maxTokens that is unset or a whole number, and about a config with no memories or judges", () => {
    expect(
      found(
        configOf({
          defaults: { models: { maxTokens: 4096 } },
          agents: { a: { maxTokens: 1 }, b: {} },
        }),
      ),
    ).toEqual([]);
  });

  it("names a reasoning that leaves the thinking to the model, or turns it on with no bound, by the place", () => {
    const unbounded = (where: string, problem: string) => ({
      code: "limits.reasoning-unbounded",
      message: `w-workflow ${UNBOUNDED(where, problem)}`,
      nodes: ["w-workflow"],
    });
    const none = "turns thinking on with no whole budget or effort";
    expect(
      found(
        configOf({
          defaults: { models: { thinking: { kind: "model-decides" } } },
          agents: {
            a: { thinking: { kind: "on" } },
            b: { thinking: { kind: "on", budget: { tokens: 0 }, effort: "high" } },
            c: { thinking: { kind: "on", budget: { tokens: 1.5 } } },
          },
          memories: { m: { model: { thinking: { kind: "on" } } } },
          judges: { j: { thinking: { kind: "off" } } },
        }),
      ),
    ).toEqual([
      unbounded("defaults.models", "leaves the thinking to the model"),
      unbounded("agents.a", none),
      unbounded("agents.b", none),
      unbounded("agents.c", none),
      unbounded("memories.m", none),
    ]);
  });

  it("accepts a reasoning that is bounded: off, a whole budget, an effort alone, none, or no object", () => {
    expect(
      found(
        configOf({
          agents: {
            a: { thinking: { kind: "off" } },
            b: { thinking: { kind: "on", budget: { tokens: 100 } } },
            c: { thinking: { kind: "on", effort: "low" } },
            d: { thinking: null },
            e: { thinking: "high" },
            f: { thinking: { kind: "on", budget: { tokens: 100 }, effort: "low" } },
          },
        }),
      ),
    ).toEqual([]);
  });
});

describe("the output ceiling a model call needs", () => {
  const use = (settings: object | undefined, purpose = ModelKind.Chat): ModelUse => ({
    key: "agents.scout-agent",
    model: "m",
    purpose,
    modelProvider: "p",
    settings: settings as ModelUse["settings"],
  });

  it("is required of a chat use whose cascade gives none, in these words, and of no other", () => {
    const config = configOf({});
    const missing = maxTokensRequiredViolations(config, [
      use(undefined),
      use({ model: "m" }),
      use({ model: "m", maxTokens: 10 }),
      use(undefined, ModelKind.Decisions),
    ]);
    const message =
      "w-workflow agents.scout-agent = m: no maxTokens — the output ceiling of a model call comes from the component, else @Workflow({ defaults: { models: { maxTokens: 4096 } } }), else @Application({ defaults: { models: { maxTokens: 4096 } } }), with no built-in value";
    expect(missing.map(({ code, message: text, nodes }) => ({ code, text, nodes }))).toEqual([
      { code: "limits.max-tokens-required", text: message, nodes: ["w-workflow"] },
      { code: "limits.max-tokens-required", text: message, nodes: ["w-workflow"] },
    ]);
    expect(
      maxTokensRequiredViolations(configOf({ defaults: { models: { maxTokens: 5 } } }), [
        use(undefined),
        use({ model: "m" }),
      ]).map(({ code }) => code),
    ).toEqual(["limits.max-tokens-required"]);
  });

  it("is the last line of defence's error, naming the model and no node", () => {
    const error = maxTokensMissing("some/model");
    expect(error.violations).toStrictEqual([
      {
        code: "limits.max-tokens-required",
        message:
          "some/model: no maxTokens — set defaults.models.maxTokens on the workflow or the application",
        nodes: [],
      },
    ]);
  });
});

@ModelProvider({
  name: "free-thinker-model-provider",
  description: "Thinks without a bound",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://a.test/v1", apiKey: secret("A_KEY") }),
  timeout: seconds(10),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  promptCaching: PromptCaching.off(),
  reasoning: { kind: "model-decides" } as never,
})
class FreeThinker {}

@ModelProvider({
  name: "bounded-model-provider",
  description: "Thinks within a bound",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://b.test/v1", apiKey: secret("B_KEY") }),
  timeout: seconds(10),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  promptCaching: PromptCaching.off(),
  reasoning: Reasoning.off(),
})
class Bounded {}

describe("the reasoning of a provider", () => {
  it("is named by the provider where it is unbounded, and passes where it is bounded", () => {
    const providers = asFixture<readonly ModelProviderType[]>([Bounded, FreeThinker]);
    expect(
      providerReasoningViolations(providers).map(({ code, message, nodes }) => ({
        code,
        message,
        nodes,
      })),
    ).toEqual([
      {
        code: "limits.reasoning-unbounded",
        message: UNBOUNDED(
          "model provider free-thinker-model-provider",
          "leaves the thinking to the model",
        ),
        nodes: ["free-thinker-model-provider"],
      },
    ]);
  });
});
