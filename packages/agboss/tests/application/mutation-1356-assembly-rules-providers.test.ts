/**
 * #1356 (shard `assembly-rules`): the providers an application lists and the model provider it names are both
 * read by its price, mode and timeout rules, each reported once, and an application that lists none reports none.
 */
import { describe, expect, it } from "vitest";
import type { ApplicationOptions } from "../../src/application/application.js";
import { applicationRuleViolations } from "../../src/application/application-rules.js";
import { limitViolations, withNamedModelProvider } from "../../src/application/limit-rules.js";
import { ModelCost, ModelProvider } from "../../src/models/index.js";
import type { TransportModelProviderOptions } from "../../src/models/model-provider.decorator.js";
import { MAX_TIMEOUT } from "../../src/units/timer-limits.js";
import type { Milliseconds } from "../../src/units/index.js";
import { seconds, minutes } from "../../src/units/index.js";
import { answer } from "../models/transport/bedrock-provider.fixture.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { OrdersWorkflow } from "./fixtures/desks.application.js";

class ShopApplication {
  readonly fixture = true;
}

const transport = (
  name: string,
  rest: Partial<TransportModelProviderOptions>,
): TransportModelProviderOptions => ({
  name,
  description: "A transport",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  ...rest,
});

const slow = (MAX_TIMEOUT + 1) as Milliseconds;

@ModelProvider(transport("slow-model-provider", { timeout: slow }))
class SlowProvider {
  complete() {
    return Promise.resolve(answer("never"));
  }
}

@ModelProvider(
  transport("priced-model-provider", {
    cost: {
      kind: "from-prices",
      prices: { m: { inputPerMillion: -1 as never, outputPerMillion: 1 as never } },
    },
  }),
)
class PricedProvider {
  complete() {
    return Promise.resolve(answer("never"));
  }
}

class BareProvider {
  readonly fixture = true;
}
ModelProvider(transport("bare-model-provider", {}))(BareProvider as never);

const options = (rest: Partial<ApplicationOptions>): ApplicationOptions => ({
  name: "shop-application",
  version: "1.0.0",
  workflows: [OrdersWorkflow],
  budgets: TEST_BUDGETS,
  ...rest,
});

const codesOf = (given: ApplicationOptions) =>
  applicationRuleViolations(ShopApplication, given).map((one) => `${one.code}: ${one.message}`);

describe("#1356: the model providers an application's limit and price rules read", () => {
  it("reads a provider that is listed, and one that is only named by modelProvider", () => {
    for (const given of [{ providers: [SlowProvider] }, { modelProvider: SlowProvider }]) {
      expect(limitViolations(options(given)).map((one) => one.code)).toEqual([
        "limits.timeout-invalid",
      ]);
      expect(codesOf(options(given))).toEqual([
        expect.stringMatching(/^limits\.timeout-invalid: slow-model-provider \(SlowProvider\)/),
      ]);
    }
  });

  it("reads a named provider among the listed ones, once when it is in both", () => {
    expect(
      limitViolations(options({ providers: [PricedProvider], modelProvider: SlowProvider })),
    ).toHaveLength(1);
    expect(
      codesOf(options({ providers: [SlowProvider, PricedProvider], modelProvider: SlowProvider })),
    ).toEqual([
      expect.stringMatching(/^model\.price-invalid: priced-model-provider \(PricedProvider\)/),
      expect.stringMatching(/^limits\.timeout-invalid: slow-model-provider/),
    ]);
  });

  it("names a price that is no number of dollars from 0, in a listed provider or the named one", () => {
    for (const given of [{ providers: [PricedProvider] }, { modelProvider: PricedProvider }]) {
      expect(codesOf(options(given))).toEqual([
        expect.stringMatching(/^model\.price-invalid: priced-model-provider \(PricedProvider\)/),
      ]);
    }
  });

  it("names a provider with neither a driver nor complete(request), listed or named", () => {
    for (const given of [{ providers: [BareProvider] }, { modelProvider: BareProvider }]) {
      expect(codesOf(options(given))).toEqual([
        "model-provider.both-modes: bare-model-provider (BareProvider) has neither a driver nor complete(request) (a transport)",
      ]);
    }
  });

  it("lists the providers, then the named one, each once", () => {
    expect(withNamedModelProvider(options({}))).toEqual([]);
    expect(withNamedModelProvider(options({ providers: [SlowProvider] }))).toEqual([SlowProvider]);
    expect(withNamedModelProvider(options({ modelProvider: PricedProvider }))).toEqual([
      PricedProvider,
    ]);
    expect(
      withNamedModelProvider(
        options({ providers: [SlowProvider, PricedProvider], modelProvider: PricedProvider }),
      ),
    ).toEqual([SlowProvider, PricedProvider]);
  });

  it("finds nothing when no provider is listed or named", () => {
    expect(codesOf(options({}))).toEqual([]);
    expect(codesOf(options({ providers: [] }))).toEqual([]);
  });
});
