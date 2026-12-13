/**
 * #1585 (regression): a model judge an eval binds itself — `eval run` / `eval matrix` judges, the shadow-replay
 * `--judges` (all `bindingOf`), the variants generator and the judge-gate seed generator — is priced by its own
 * provider's table like an agent's model. It was bound with no price, so every call on a table-priced provider
 * failed `ConfigError.ModelCost`. A model that truly has no price still fails closed.
 */
import { describe, expect, it } from "vitest";
import { inline } from "../../src/index.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { bindingOf, type JudgeBindingDeps } from "../../src/eval/run/judge-check.js";
import { seedGeneratorOf } from "../../src/eval/judge-gate/seed-judge-world.js";
import { variantGeneratorOf } from "../../src/eval/seed/variants-world.js";
import { CostSource, recordUsage } from "../../src/finops/usage.js";
import { ModelKind } from "../../src/llm/decision-errors.js";
import type { JudgeBinding, RegistryGateway } from "../../src/llm/registry.js";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import type { ResolvedModelSettings } from "../../src/config/types.js";
import { directoryOf, modelPricingOf } from "../../src/models/workflow-models.js";
import { asDeclared, type PricedUse } from "../../src/models/model-pricing.js";
import {
  BareLocalProvider,
  PricedLocalProvider,
  PRICES,
} from "../models/fixtures/component-prices.workflow.js";
import { testConfig } from "../helpers.js";

const PRICED = "priced-local-model-provider";
const BARE = "bare-local-model-provider";
const JUDGE = { name: "quality", deps: [], prompt: inline("is it good") };
const answer = { usage_metadata: { input_tokens: 10, output_tokens: 5 } };

/** A gateway that remembers the settings each chat model was made with. */
function recordingGateway() {
  const made: ResolvedModelSettings[] = [];
  const gateway: RegistryGateway = {
    chatModel: ({ settings }) => {
      made.push(settings);
      return new FakeListChatModel({ responses: [] });
    },
  };
  return { gateway, made };
}

const depsOf = (gateway: RegistryGateway, pricing = priced): JudgeBindingDeps => ({
  config: testConfig,
  evaluation: { gateway, pricing },
});
const priced = modelPricingOf(directoryOf([PricedLocalProvider, BareLocalProvider]));
const priceOf = (model: string): PricedUse["price"] =>
  priced<PricedUse>({ model, modelProvider: PRICED }).price;

const firstOf = (made: readonly ResolvedModelSettings[]): ResolvedModelSettings => {
  const [first] = made;
  if (first === undefined) throw new Error("no chat model was made");
  return first;
};

const settingsOf = (binding: JudgeBinding | undefined): ResolvedModelSettings => {
  if (binding?.kind !== ModelKind.Chat) throw new Error("a chat binding was expected");
  return binding.chat.settings;
};

describe("#1585: an eval judge is priced by its provider like an agent's model", () => {
  it("bindingOf (eval run, eval matrix, shadow-replay --judges): the table's price, call priced", () => {
    const { gateway, made } = recordingGateway();
    const profiled = {
      ...testConfig,
      judges: { quality: { model: "p/agent", modelProvider: PRICED } },
    };
    const deps = { ...depsOf(gateway), config: profiled };

    const settings = settingsOf(bindingOf(deps, JUDGE, undefined));

    expect(made).toHaveLength(1);
    expect(settings.price).toEqual(priceOf("p/agent"));
    const record = recordUsage("judge:quality", firstOf(made), answer);
    expect(record.costSource).toBe(CostSource.PriceTable);
    expect(record.costUsd).toBeCloseTo(
      (10 * PRICES.agent.input + 5 * PRICES.agent.output) / 1e6,
      12,
    );
  });

  it("variantGeneratorOf (eval variants): priced by the chosen provider", () => {
    const { gateway, made } = recordingGateway();
    const meta = { name: "suite" };

    variantGeneratorOf(depsOf(gateway), meta, { model: "p/router", provider: PRICED });

    expect(made[0]?.price).toEqual(priceOf("p/router"));
    expect(made[0]?.price).toBeDefined();
  });

  it("seedGeneratorOf (judge-gate seed): priced by the chosen provider", () => {
    const { gateway, made } = recordingGateway();
    const record = { ...JUDGE, model: "p/rerank" };

    seedGeneratorOf(depsOf(gateway), record, { provider: PRICED });

    expect(made[0]?.price).toEqual(priceOf("p/rerank"));
    expect(made[0]?.price).toBeDefined();
  });

  it("a model the provider's table does not list still fails closed at its first call", () => {
    const { gateway, made } = recordingGateway();
    variantGeneratorOf(
      depsOf(gateway),
      { name: "suite" },
      {
        model: "p/not-in-the-table",
        provider: PRICED,
      },
    );

    const settings = made[0];
    expect(settings?.price).toBeUndefined();
    expect(settings?.unpriced).toBeUndefined();
    expect(() => recordUsage("judge:quality", firstOf(made), answer)).toThrow(
      ConfigError.ModelCost,
    );
  });

  it("a provider with no cost marks its judge unpriced (tokens kept, 0 USD), as for an agent", () => {
    const { gateway, made } = recordingGateway();
    variantGeneratorOf(
      depsOf(gateway),
      { name: "suite" },
      {
        model: "p/agent",
        provider: BARE,
      },
    );

    const record = recordUsage("judge:quality", firstOf(made), answer);
    expect(record.costSource).toBe(CostSource.Unpriced);
  });

  it("outside an application (no pricing) the settings stay as declared, and fail closed", () => {
    const { gateway, made } = recordingGateway();
    const deps = { config: testConfig, evaluation: { gateway } };
    variantGeneratorOf(
      deps,
      { name: "suite" },
      {
        model: "p/agent",
        provider: PRICED,
      },
    );

    expect(made[0]?.price).toBeUndefined();
    expect(asDeclared(firstOf(made))).toBe(firstOf(made));
  });
});
