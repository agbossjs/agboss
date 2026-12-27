/**
 * Review 0.1.4 M1, M2: a decision's calls and its spend are counted under one model, and an answer that is no JSON or
 * breaks off is billed like any other that cannot be used — by a judge's decision, a router's, and down a chain.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DecisionError } from "../../src/core/error-families/decision-errors.js";
import {
  billedDecisionRecord,
  decisionSpendOf,
  partialDecisionRecord,
} from "../../src/finops/failed-decision.js";
import { pricedDecisionRecord } from "../../src/finops/decision-price.js";
import { chargedDecision } from "../../src/llm/charged-decision.js";
import { failedCallWith } from "../../src/models/transport/failed-call.js";
import { CostSource } from "../../src/finops/cost-source.js";
import { NO_PROVIDER, ZERO_USAGE } from "../../src/finops/usage.js";
import { listenToUsage } from "../../src/finops/usage-listener.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { createProviderGateway } from "../../src/llm/gateway.js";
import {
  CircuitBreakerPolicy,
  DecisionsDriver,
  ModelCost,
  ModelProvider,
} from "../../src/models/index.js";
import { ModelProviderDirectory } from "../../src/models/resolve.js";
import { minutes, seconds, usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { asFixture } from "../helpers/as-fixture.js";
import { instanceCalls } from "../models/gateway.js";
import type { ModelPricing } from "../../src/models/model-pricing.js";
import type { PartialSpend } from "../../src/models/transport/stream-partial.js";

const PRICE = { inputPerMillion: usd(1_000_000), outputPerMillion: usd(1_000_000) };
const common = {
  timeout: seconds(5),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 9,
    failureWindow: minutes(1),
    openDuration: seconds(30),
  }),
};

@ModelProvider({
  ...common,
  name: "broken-backup",
  driver: DecisionsDriver({ baseUrl: "http://backup.test/v1" }),
  cost: ModelCost.fromPrices({ "backup/decide": PRICE }),
  model: "backup/decide",
})
class Backup {}

@ModelProvider({
  ...common,
  name: "broken-primary",
  driver: DecisionsDriver({ baseUrl: "http://primary.test/v1" }),
  cost: ModelCost.fromPrices({ "primary/decide": PRICE }),
  model: "primary/decide",
  fallback: { provider: Backup },
})
class Primary {}

const usage = { input_tokens: 10, output_tokens: 1 };
const decided = (model?: string) => () =>
  Response.json({ model, answers: { q: { type: "boolean", probability: 0.9 } }, usage });
const notJson = () => new Response('{"answers":{"q":');
/** A 200 whose body breaks off: the connection is gone, a failure of the provider's own. */
const broken = () =>
  new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("socket hang up"));
      },
    }),
  );
const down = () => new Response("down", { status: 503 });

function gatewayOver(primary: () => Response, backup: () => Response) {
  const directory = ModelProviderDirectory.of([Primary]);
  return createProviderGateway(directory, {
    env: {},
    calls: instanceCalls(),
    send: (input) =>
      Promise.resolve((input as string).startsWith("http://primary.test/") ? primary() : backup()),
  });
}

const asked = {
  caller: "judge:j",
  model: "primary/decide",
  modelProvider: "broken-primary",
  request: { state: "x", questions: { q: { type: "boolean", instructions: "Is it?" } } },
} as const;

/** `work` inside a step: what the step was reported, what the meters were told, and its outcome. */
async function inStep<T>(work: () => Promise<T>) {
  const told: UsageRecord[] = [];
  const reported: UsageRecord[] = [];
  listenToUsage((record) => told.push(record));
  const services = { reportUsage: (record: UsageRecord) => void reported.push(record) };
  const outcome: unknown = await runInFrame({ ...testFrame(), services }, work).catch(
    (error: unknown) => error,
  );
  return { told, reported, outcome };
}

const servedBy = (record: UsageRecord | undefined) => [record?.provider, record?.model];

afterEach(() => {
  listenToUsage(undefined);
  vi.restoreAllMocks();
});

describe("review 0.1.4 M1: one model label for a decision's calls and its spend", () => {
  it("an answer that names a dated snapshot is told under the model asked, and kept under the reported name", async () => {
    const gateway = gatewayOver(decided("primary/decide-2026-11-01"), down);

    const { told, outcome } = await inStep(() => gateway.decide(asked));

    expect(outcome).toMatchObject({ usage: { model: "primary/decide-2026-11-01" } });
    expect(told.map(servedBy)).toEqual([["broken-primary", "primary/decide"]]);
  });

  it("a fallback's answer is told under the fallback's model", async () => {
    const gateway = gatewayOver(down, decided("backup/decide-2026-11-01"));

    const { told } = await inStep(() => gateway.decide(asked));

    expect(told.map(servedBy)).toEqual([["broken-backup", "backup/decide"]]);
  });
});

describe("review 0.1.4 M2: a decision whose answer cannot be read is billed once", () => {
  it("a body that is no JSON is an invalid answer with an estimate at the table's price", async () => {
    const gateway = gatewayOver(notJson, decided());

    const { told, reported, outcome } = await inStep(() => gateway.decide(asked));

    expect(outcome).toBeInstanceOf(DecisionError.InvalidResponse);
    const spend = decisionSpendOf(outcome);
    expect(spend).toMatchObject({ caller: "judge:j", model: "primary/decide" });
    expect(spend?.inputTokens).toBeGreaterThan(0);
    expect(spend?.costUsd).toBe((spend?.inputTokens ?? 0) + (spend?.outputTokens ?? 0));
    expect(told).toHaveLength(1);
    expect(reported).toEqual([]);
  });

  it("a router's decision of that kind fails with its spend", async () => {
    const gateway = gatewayOver(notJson, decided());
    const request = { input: "x", options: [{ name: "a", description: "a" }] };
    const model = {
      kind: "jev",
      model: "primary/decide",
      modelProvider: "broken-primary",
    } as const;

    const { told, outcome } = await inStep(() =>
      gateway.routeTo({ router: "main", model, request }),
    );

    expect(outcome).toMatchObject({ kind: "failed", usage: { caller: "router:main" } });
    expect(told).toHaveLength(1);
    expect(told[0]?.inputTokens).toBeGreaterThan(0);
  });

  it("a body that breaks off, answered by the backup: each is recorded under its own provider", async () => {
    const gateway = gatewayOver(broken, decided());

    const { told, reported, outcome } = await inStep(() => gateway.decide(asked));

    expect(outcome).toMatchObject({ usage: { provider: "broken-backup", inputTokens: 10 } });
    expect(reported.map(servedBy)).toEqual([["broken-primary", "primary/decide"]]);
    expect(reported[0]?.inputTokens).toBeGreaterThan(0);
    expect(told).toHaveLength(2);
  });

  it("a chain that breaks off to its end: the last share is the error's, the others the step's", async () => {
    const gateway = gatewayOver(broken, broken);

    const { told, reported, outcome } = await inStep(() => gateway.decide(asked));

    expect(String(outcome)).toContain("socket hang up");
    expect(reported.map(servedBy)).toEqual([["broken-primary", "primary/decide"]]);
    expect(servedBy(decisionSpendOf(outcome))).toEqual(["broken-backup", "backup/decide"]);
    expect(told).toHaveLength(2);
  });

  it("a router whose decision broke off fails with the spend of its call", async () => {
    const gateway = gatewayOver(broken, broken);
    const request = { input: "x", options: [{ name: "a", description: "a" }] };
    const model = {
      kind: "jev",
      model: "primary/decide",
      modelProvider: "broken-primary",
    } as const;

    const { reported, outcome } = await inStep(() =>
      gateway.routeTo({ router: "main", model, request }),
    );

    expect(outcome).toMatchObject({ kind: "failed", usage: { provider: "broken-backup" } });
    expect(reported.map((record) => record.caller)).toEqual(["router:main"]);
  });

  it("a call refused before any answer costs nothing", async () => {
    const { told, reported, outcome } = await inStep(() => gatewayOver(down, down).decide(asked));

    expect(decisionSpendOf(outcome)).toBeUndefined();
    expect([...told, ...reported]).toEqual([]);
  });

  it("billedDecisionRecord marks Estimated when only output_tokens is missing and Unpriced when both are reported", () => {
    const call = { caller: "judge:j", model: "m", provider: "p" };
    const noOutput = billedDecisionRecord(call, "req", { usage: { input_tokens: 7 } });
    const bothReported = billedDecisionRecord(call, "req", {
      usage: { input_tokens: 7, output_tokens: 3 },
    });

    expect(noOutput).toMatchObject({
      inputTokens: 7,
      outputTokens: Math.ceil(JSON.stringify({ usage: { input_tokens: 7 } }).length / 4),
      costSource: CostSource.Estimated,
    });
    expect(bothReported).toMatchObject({
      inputTokens: 7,
      outputTokens: 3,
      costSource: CostSource.Unpriced,
    });
  });

  it("partialDecisionRecord keeps Estimated only when spend.isEstimated is true", () => {
    const call = { caller: "judge:j", model: "m", provider: "p" };
    expect(partialDecisionRecord(call, { usage: ZERO_USAGE, isEstimated: true }).costSource).toBe(
      CostSource.Estimated,
    );
    expect(
      partialDecisionRecord(
        call,
        asFixture<PartialSpend>({ usage: ZERO_USAGE, isEstimated: false }),
      ).costSource,
    ).toBe(CostSource.Unpriced);
    expect(partialDecisionRecord(call, { usage: ZERO_USAGE }).costSource).toBe(CostSource.Unpriced);
  });

  it("pricedDecisionRecord keeps Estimated when pricing an estimated record by table", () => {
    const estimated = {
      ...ZERO_USAGE,
      caller: "judge:j",
      model: "primary/decide",
      provider: "broken-primary",
      inputTokens: 1,
      outputTokens: 1,
      costUsd: usd(0),
      costSource: CostSource.Estimated,
    };
    const pricing: ModelPricing = asFixture<ModelPricing>(() => ({
      price: PRICE,
      unpriced: undefined,
    }));
    const priced = pricedDecisionRecord(estimated, undefined, "primary/decide", pricing);
    expect(priced).toMatchObject({ costUsd: usd(2), costSource: CostSource.Estimated });
  });

  it("chargedDecision bills unchained retried/partial spends under asked provider and NO_PROVIDER, and splits 3-share chains properly", async () => {
    const spend = (inputTokens: number) => ({ usage: { ...ZERO_USAGE, inputTokens } });
    const unchained = failedCallWith(new Error("boom"), { retried: [spend(1)], spend: spend(2) });
    const { reported: r1, outcome: o1 } = await inStep(() =>
      chargedDecision({ caller: "judge:j", model: "m" }, () => Promise.reject(unchained)),
    );
    expect(r1).toEqual([
      expect.objectContaining({ provider: NO_PROVIDER, model: "m", inputTokens: 1 }),
    ]);
    expect(decisionSpendOf(o1)).toMatchObject({
      provider: NO_PROVIDER,
      model: "m",
      inputTokens: 2,
    });

    const { reported: rWithProvider, outcome: oWithProvider } = await inStep(() =>
      chargedDecision({ caller: "judge:j", model: "m", provider: "custom-p" }, () =>
        Promise.reject(unchained),
      ),
    );
    expect(rWithProvider).toEqual([
      expect.objectContaining({ provider: "custom-p", model: "m", inputTokens: 1 }),
    ]);
    expect(decisionSpendOf(oWithProvider)).toMatchObject({
      provider: "custom-p",
      model: "m",
      inputTokens: 2,
    });

    const three = failedCallWith(new Error("boom"), {
      decisions: [
        { provider: "p1", model: "m1", spend: spend(1) },
        { provider: "p2", model: "m2", spend: spend(2) },
        { provider: "p3", model: "m3", spend: spend(3) },
      ],
    });
    const { reported: r2, outcome: o2 } = await inStep(() =>
      chargedDecision({ caller: "judge:j", model: "m1", provider: "p1" }, () =>
        Promise.reject(three),
      ),
    );
    expect(r2.map((r) => [r.provider, r.model, r.inputTokens])).toEqual([
      ["p1", "m1", 1],
      ["p2", "m2", 2],
    ]);
    expect(decisionSpendOf(o2)).toMatchObject({ provider: "p3", model: "m3", inputTokens: 3 });
  });
});
