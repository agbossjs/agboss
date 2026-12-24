/**
 * Review 0.1.4 M1, M2: a decision's calls and its spend are counted under one model, and an answer that is no JSON or
 * breaks off is billed like any other that cannot be used — by a judge's decision, a router's, and down a chain.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DecisionError } from "../../src/core/error-families/decision-errors.js";
import { decisionSpendOf } from "../../src/finops/failed-decision.js";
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
import { instanceCalls } from "../models/gateway.js";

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
});
