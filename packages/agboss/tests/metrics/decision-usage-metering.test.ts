/**
 * #1612 review I-2: a decision's usage — the final, priced record — is told to the model meters once, the answer
 * that is no usable decision (billed all the same) included; a decision is not a model call that goes uncounted.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Decision } from "../../src/llm/decisions.js";
import { createModelGateway } from "../../src/llm/gateway.js";
import { createJevRouter } from "../../src/routers/index.js";
import { listenToUsage } from "../../src/finops/usage-listener.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import type { ModelPricing } from "../../src/models/model-pricing.js";
import { usd } from "../../src/units/index.js";

const PRICE = { inputPerMillion: usd(2), outputPerMillion: usd(8) };
const pricing: ModelPricing = (settings) => ({ ...settings, price: PRICE });
const questions = { q: Decision.boolean("is it?") };
const request = { state: "text", questions };
const usage = { input_tokens: 1_000_000, output_tokens: 500_000 };
const told: UsageRecord[] = [];

const gatewayOver = (answer: unknown) =>
  createModelGateway({
    chatModel: () => {
      throw new Error("no chat");
    },
    jevClient: () => Promise.resolve(answer),
    pricing,
  });

const spec = { caller: "judge:quality", model: "m", modelProvider: "decisions", request };

afterEach(() => {
  listenToUsage(undefined);
  told.length = 0;
});

describe("#1612 review I-2: decision usage reaches the model meters", () => {
  it("a decision is told once, at the price of its table", async () => {
    listenToUsage((record) => told.push(record));

    await gatewayOver({ answers: { q: { type: "boolean", probability: 0.5 } }, usage }).decide(
      spec,
    );

    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      caller: "judge:quality",
      costUsd: usd(6),
      inputTokens: 1_000_000,
    });
  });

  it("a billed answer that is no valid decision is told once, and still fails", async () => {
    listenToUsage((record) => told.push(record));

    await expect(gatewayOver({ answers: {}, usage }).decide(spec)).rejects.toThrow();

    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ costUsd: usd(6), outputTokens: 500_000 });
  });

  it("a jev router's decision, and its billed unreadable answer, are told once each", async () => {
    listenToUsage((record) => told.push(record));
    const routerOver = (answer: unknown) =>
      createJevRouter({
        name: "main",
        model: "m",
        provider: "decisions",
        pricing,
        client: () => Promise.resolve(answer),
      });
    const options = [{ name: "a", description: "a" }];
    const asked = { input: "text", options };

    await routerOver({
      answers: { route: { type: "choice", choice: "a", probability: 0.9 } },
      usage,
    }).route(asked);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ caller: "router:main", costUsd: usd(6) });

    await routerOver({ answers: {}, usage }).route(asked);
    expect(told).toHaveLength(2);
  });
});
