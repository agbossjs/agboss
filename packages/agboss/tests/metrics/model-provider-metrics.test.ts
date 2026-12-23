/**
 * #1612 AC1 — model and embedding provider metrics: calls with their outcome, duration and (streamed only) time to the
 * first content token; billed tokens and USD under the serving provider and model, a fallback hop under its own;
 * the provider gate's queue wait, depth and 429 throttles; the breaker's state set and its transitions; fallbacks.
 * The `model` label is bounded by the application's declared models (`other` for anything else), no label carries an
 * id, a tenant or an error text, durations are on the instance's clock.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { StreamEventKind, type ExecutionStreamEvent } from "../../src/run/types.js";
import {
  ModelFailure,
  ModelProviderFailureError,
  RateLimitPolicy,
} from "../../src/models/index.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds, usd } from "../../src/units/index.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { CostSource } from "../../src/finops/usage.js";
import { ChatStart } from "../channels/approval.workflow.js";
import { execute } from "../helpers/flow.js";
import { instanceCalls } from "../models/gateway.js";
import { ScriptedBedrockClient } from "../models/transport/bedrock-provider.fixture.js";
import { transportApp } from "../models/transport/transport-app.js";
import {
  ScriptedStreamClient,
  StreamSdkClient,
  TransportStreamApplication,
  failingFirst,
  streamOf,
  usageOf,
} from "../models/streaming/transport-streaming.fixture.js";
import { TransportStreamFallbackApplication } from "../models/streaming/transport-stream-fallback.fixture.js";
import {
  sseServer,
  streamOf as sseStreamOf,
  type SseServer,
} from "../models/streaming/sse-server.js";
import { countedCall } from "../../src/models/calls/metered-call.js";
import { outcomeOfFailure } from "../../src/models/calls/call-outcome.js";
import { modelMetersOn, OTHER_MODEL } from "../../src/metrics/model-metrics.js";
import { modelGaugesOf } from "../../src/metrics/model-gauges.js";
import {
  MODEL_DURATION_BUCKETS,
  MODEL_QUEUE_WAIT_BUCKETS,
  MODEL_TTFT_BUCKETS,
} from "../../src/metrics/metric-catalog.js";
import {
  collect,
  instanceMeter,
  totalOf,
  valueOf,
  type Collected,
} from "./support/metric-reader.js";

const warn = vi.fn();
const log = { info: vi.fn(), warn, error: vi.fn() };
afterEach(() => {
  warn.mockClear();
});

const point = (collected: Collected, name: string) =>
  collected.get(name)?.data.dataPoints[0]?.value;
const hist = (collected: Collected, name: string) =>
  point(collected, name) as { sum: number; count: number; buckets: { boundaries: number[] } };

describe("#1612 AC1: the buckets are the documented ones", () => {
  it("duration, ttft and queue wait", () => {
    expect(MODEL_DURATION_BUCKETS).toEqual([0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120]);
    expect(MODEL_TTFT_BUCKETS).toEqual([0.05, 0.1, 0.2, 0.4, 0.8, 1.5, 3, 6, 15, 30]);
    expect(MODEL_QUEUE_WAIT_BUCKETS).toEqual([0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 60]);
  });
});

describe("#1612 AC1: the meters of a call", () => {
  const record = (over: Partial<UsageRecord>): UsageRecord => ({
    caller: "agent:a",
    model: "m/known",
    provider: "p1",
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 30,
    cacheWriteTokens: 10,
    costUsd: usd(0.5),
    costSource: CostSource.PriceTable,
    ...over,
  });

  it("tokens are the disjoint kinds (uncached input, output, cache read, cache write) and spend is the record's USD", async () => {
    const meter = instanceMeter();
    const meters = modelMetersOn(meter.provider.getMeter("t"), log, new Set(["m/known"]));

    meters.usage(record({}));

    const collected = await collect(meter);
    const labels = { provider: "p1", model: "m/known", workflow: "" };
    expect(valueOf(collected, "agboss.instance.models.tokens", { ...labels, kind: "input" })).toBe(
      60,
    );
    expect(valueOf(collected, "agboss.instance.models.tokens", { ...labels, kind: "output" })).toBe(
      20,
    );
    expect(
      valueOf(collected, "agboss.instance.models.tokens", { ...labels, kind: "cache_read" }),
    ).toBe(30);
    expect(
      valueOf(collected, "agboss.instance.models.tokens", { ...labels, kind: "cache_write" }),
    ).toBe(10);
    expect(valueOf(collected, "agboss.instance.models.spend", labels)).toBe(0.5);
  });

  it("a zero kind and a zero price record no point", async () => {
    const meter = instanceMeter();
    const meters = modelMetersOn(meter.provider.getMeter("t"), log, new Set(["m/known"]));

    meters.usage(record({ cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: usd(0) }));

    const collected = await collect(meter);
    expect(
      collected.get("agboss.instance.models.tokens")?.points.map((p) => p.attributes.kind),
    ).toEqual(["input", "output"]);
    expect(collected.has("agboss.instance.models.spend")).toBe(false);
  });

  it("a custom transport answering 1000 distinct model strings makes one `other` series, never 1000", async () => {
    const meter = instanceMeter();
    const meters = modelMetersOn(meter.provider.getMeter("t"), log, new Set(["m/known"]));

    for (let index = 0; index < 1000; index += 1) {
      meters.usage(record({ model: `random-${String(index)}-${Math.random().toString(36)}` }));
      meters.call({
        provider: "p1",
        model: `random-${String(index)}`,
        operation: "agent",
        outcome: "succeeded",
        seconds: 1,
      });
    }
    meters.call({
      provider: "p1",
      model: "m/known",
      operation: "agent",
      outcome: "succeeded",
      seconds: 1,
    });

    const collected = await collect(meter);
    const models = new Set(
      [
        "agboss.instance.models.calls",
        "agboss.instance.models.tokens",
        "agboss.instance.models.spend",
      ].flatMap((name) => (collected.get(name)?.points ?? []).map((p) => p.attributes.model)),
    );
    expect([...models].sort()).toEqual(["m/known", OTHER_MODEL]);
    expect(totalOf(collected, "agboss.instance.models.calls")).toBe(1001);
  });

  it("a fallback's models are bounded the same way, its reason and providers are the labels", async () => {
    const meter = instanceMeter();
    const meters = modelMetersOn(meter.provider.getMeter("t"), log, new Set(["a", "b"]));

    meters.fallback({
      fromProvider: "p1",
      toProvider: "p2",
      fromModel: "a",
      toModel: "b",
      reason: "circuit-open",
    });
    meters.fallback({
      fromProvider: "p1",
      toProvider: "p2",
      fromModel: "zzz",
      toModel: "b",
      reason: "failed",
    });

    const collected = await collect(meter);
    expect(
      collected.get("agboss.instance.models.fallbacks")?.points.map((p) => p.attributes),
    ).toEqual([
      {
        from_provider: "p1",
        to_provider: "p2",
        from_model: "a",
        to_model: "b",
        reason: "circuit-open",
      },
      {
        from_provider: "p1",
        to_provider: "p2",
        from_model: "other",
        to_model: "b",
        reason: "failed",
      },
    ]);
  });

  it("a breaker's change of state is one transition by provider, from and to", async () => {
    const meter = instanceMeter();
    const meters = modelMetersOn(meter.provider.getMeter("t"), log, new Set());

    meters.transition("p1", "closed", "open");
    meters.transition("p1", "closed", "open");
    meters.transition("p1", "open", "half-open");

    const collected = await collect(meter);
    expect(
      valueOf(collected, "agboss.instance.models.circuit.transitions", {
        provider: "p1",
        from: "closed",
        to: "open",
      }),
    ).toBe(2);
    expect(
      valueOf(collected, "agboss.instance.models.circuit.transitions", {
        provider: "p1",
        from: "open",
        to: "half-open",
      }),
    ).toBe(1);
  });

  it("a failing exporter is one warning, never the call's failure", () => {
    const failing = {
      createCounter: () => ({
        add: () => {
          throw new Error("exporter down");
        },
      }),
      createHistogram: () => ({ record: () => undefined }),
    };
    const meters = modelMetersOn(failing as never, log, new Set());
    const report = {
      provider: "p",
      model: "m",
      operation: "agent",
      outcome: "succeeded",
      seconds: 1,
    } as const;

    expect(() => {
      meters.call(report);
      meters.call(report);
      meters.throttled("p");
    }).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe("metrics.model-uncounted");
  });
});

describe("#1612 AC1: a counted call is timed on the instance's clock", () => {
  it("duration 5 s, time to the first content 3 s; the outcome is told once", async () => {
    const meter = instanceMeter();
    const clock = new VirtualClock();
    const models = modelMetersOn(meter.provider.getMeter("t"), log, new Set(["m"]));
    const call = countedCall(
      { models, rag: {} as never, clock },
      { provider: "p", model: "m", operation: "agent" },
    );

    await clock.advance("3s");
    call.firstContent();
    await clock.advance("2s");
    call.succeeded();
    call.failed(new Error("late"));
    call.firstContent();

    const collected = await collect(meter);
    expect(hist(collected, "agboss.instance.models.call.duration")).toMatchObject({
      sum: 5,
      count: 1,
    });
    expect(hist(collected, "agboss.instance.models.ttft")).toMatchObject({ sum: 3, count: 1 });
    expect(
      valueOf(collected, "agboss.instance.models.calls", {
        provider: "p",
        model: "m",
        operation: "agent",
        workflow: "",
        outcome: "succeeded",
      }),
    ).toBe(1);
    expect(totalOf(collected, "agboss.instance.models.calls")).toBe(1);
  });

  it("a call with no content has no ttft", async () => {
    const meter = instanceMeter();
    const clock = new VirtualClock();
    const models = modelMetersOn(meter.provider.getMeter("t"), log, new Set(["m"]));

    countedCall(
      { models, rag: {} as never, clock },
      { provider: "p", model: "m", operation: "embeddings" },
    ).succeeded();

    expect((await collect(meter)).has("agboss.instance.models.ttft")).toBe(false);
  });

  it.each([
    ["a caller's abort", new Error("x"), "cancelled", true],
    ["a 429", Object.assign(new Error("slow down"), { status: 429 }), "rate-limited", false],
    [
      "a transport's rate limit",
      new ModelProviderFailureError({ failure: ModelFailure.RateLimited }),
      "rate-limited",
      false,
    ],
    [
      "a transport's timeout",
      new ModelProviderFailureError({ failure: ModelFailure.Timeout }),
      "timed-out",
      false,
    ],
    ["a 408", Object.assign(new Error("t"), { status: 408 }), "timed-out", false],
    ["a TimeoutError", Object.assign(new Error("t"), { name: "TimeoutError" }), "timed-out", false],
    [
      "a server error",
      new ModelProviderFailureError({ failure: ModelFailure.ServerError }),
      "failed",
      false,
    ],
    ["anything else", new Error("boom"), "failed", false],
  ] as const)("%s is `%s`", (_name, error, outcome, aborted) => {
    const controller = new AbortController();
    if (aborted) controller.abort();
    expect(outcomeOfFailure(error, controller.signal)).toBe(outcome);
  });
});

describe("#1612 AC1: the provider gate's queue", () => {
  const ticket = { tenantId: "t1", weight: 1, signal: undefined };

  it("a call that waited 2 s is a 2 s sample of queue.wait; a call let in at once is a zero one; the depth is read at collection", async () => {
    const meter = instanceMeter();
    const clock = new VirtualClock();
    const calls = instanceCalls(clock);
    const models = modelMetersOn(meter.provider.getMeter("t"), log, new Set());
    calls.attachMeters({ models, rag: {} as never, clock });
    const gate = calls.gateOf("p1", RateLimitPolicy.of({ maxConcurrentCalls: 1 }));
    if (gate === undefined) throw new Error("no gate");

    const first = await gate.enter(ticket);
    const second = gate.enter(ticket);
    await clock.advance("2s");
    expect(gate.waitingCount()).toBe(1);
    expect(calls.waitingByProvider().get("p1")).toBe(1);
    await first.release(0);
    await clock.advance("1s");
    await second;

    const collected = await collect(meter);
    expect(hist(collected, "agboss.instance.models.queue.wait").count).toBe(2);
    expect(hist(collected, "agboss.instance.models.queue.wait").sum).toBeGreaterThanOrEqual(2);
    expect(gate.waitingCount()).toBe(0);
  });

  it("a call that left the queue without being let in (cancelled) is no wait sample", async () => {
    const meter = instanceMeter();
    const clock = new VirtualClock();
    const calls = instanceCalls(clock);
    calls.attachMeters({
      models: modelMetersOn(meter.provider.getMeter("t"), log, new Set()),
      rag: {} as never,
      clock,
    });
    const gate = calls.gateOf("p1", RateLimitPolicy.of({ maxConcurrentCalls: 1 }));
    if (gate === undefined) throw new Error("no gate");
    await gate.enter(ticket);
    const controller = new AbortController();
    const waiting = gate
      .enter({ ...ticket, signal: controller.signal })
      .catch((error: unknown) => error);

    controller.abort();
    await waiting;

    expect(hist(await collect(meter), "agboss.instance.models.queue.wait").count).toBe(1);
  });

  it("a 429 that slowed the provider down is one throttle", async () => {
    const meter = instanceMeter();
    const clock = new VirtualClock();
    const calls = instanceCalls(clock);
    calls.attachMeters({
      models: modelMetersOn(meter.provider.getMeter("t"), log, new Set()),
      rag: {} as never,
      clock,
    });
    const gate = calls.gateOf("p1", RateLimitPolicy.of({ maxConcurrentCalls: 4 }));

    await gate?.slowDown(seconds(1));

    expect(
      valueOf(await collect(meter), "agboss.instance.models.rate_limit.throttles", {
        provider: "p1",
      }),
    ).toBe(1);
  });

  it("without meters nothing is counted and a gate still works", async () => {
    const clock = new VirtualClock();
    const calls = instanceCalls(clock);
    const gate = calls.gateOf("p1", RateLimitPolicy.of({ maxConcurrentCalls: 1 }));

    const pass = await gate?.enter(ticket);

    expect(pass).toBeDefined();
    expect(calls.meters).toBeUndefined();
  });
});

describe("#1612 AC1: the breaker's state set", () => {
  it("closed / open / half-open as 1 for the current state and 0 for the others", async () => {
    const states = ["closed", "open", "half-open"] as const;
    let current: (typeof states)[number] = "closed";
    for (const [state, row] of [
      ["open", [0, 1, 0]],
      ["half-open", [0, 0, 1]],
      ["closed", [1, 0, 0]],
    ] as const) {
      current = state;
      const fresh = instanceMeter();
      const [, circuit] = modelGaugesOf(fresh.provider.getMeter("t"), {
        waiting: () => new Map(),
        breakers: [{ provider: "p1", state: () => Promise.resolve(current) }],
        log,
      });
      fresh.provider
        .getMeter("t")
        .addBatchObservableCallback(
          circuit?.callback ?? (() => undefined),
          circuit?.observables ?? [],
        );
      const collected = await collect(fresh);
      expect(
        states.map((s) =>
          valueOf(collected, "agboss.cluster.models.circuit.state", { provider: "p1", state: s }),
        ),
      ).toEqual(row);
    }
  });

  it("an unreadable breaker reports no point (no stale or zero one) and is one warning per streak", async () => {
    const meter = instanceMeter();
    let isDown = true;
    const [, circuit] = modelGaugesOf(meter.provider.getMeter("t"), {
      waiting: () => new Map(),
      breakers: [
        {
          provider: "p1",
          state: () =>
            isDown ? Promise.reject(new Error("store down")) : Promise.resolve("open" as const),
        },
      ],
      log,
    });
    meter.provider
      .getMeter("t")
      .addBatchObservableCallback(
        circuit?.callback ?? (() => undefined),
        circuit?.observables ?? [],
      );

    expect((await collect(meter)).has("agboss.cluster.models.circuit.state")).toBe(false);
    await collect(meter);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe("metrics.circuit-breaker-unreadable");

    isDown = false;
    expect(
      valueOf(await collect(meter), "agboss.cluster.models.circuit.state", {
        provider: "p1",
        state: "open",
      }),
    ).toBe(1);
    isDown = true;
    await collect(meter);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("with no breaker declared there is no state gauge; the queue gauge reads every gate, 0 when none waits", async () => {
    const meter = instanceMeter();
    const registrations = modelGaugesOf(meter.provider.getMeter("t"), {
      waiting: () =>
        new Map([
          ["p1", 0],
          ["p2", 3],
        ]),
      breakers: [],
      log,
    });
    expect(registrations).toHaveLength(1);
    meter.provider
      .getMeter("t")
      .addBatchObservableCallback(
        registrations[0]?.callback ?? (() => undefined),
        registrations[0]?.observables ?? [],
      );

    const collected = await collect(meter);
    expect(valueOf(collected, "agboss.instance.models.queue.waiting", { provider: "p1" })).toBe(0);
    expect(valueOf(collected, "agboss.instance.models.queue.waiting", { provider: "p2" })).toBe(3);
  });
});

describe(
  "#1612 AC1: a streamed and a whole call of an instance with a meter provider",
  { timeout: 30_000 },
  () => {
    const servers: SseServer[] = [];
    afterEach(async () => {
      await Promise.all(servers.splice(0).map((server) => server.close()));
    });

    async function streamingApp(script: ReturnType<typeof streamOf>) {
      const meter = instanceMeter();
      const app = await transportApp(TransportStreamApplication, {
        client: new ScriptedBedrockClient([]),
        clock: new VirtualClock(),
        overrides: new Map([[StreamSdkClient, new ScriptedStreamClient([script])]]),
        meterProvider: meter.provider,
      });
      return { app, meter };
    }

    const LABELS = { provider: "stream-1011-model-provider", model: "stream-t/model" };

    it("a streamed call: the call, its duration, its ttft, its tokens and its USD by provider, model and workflow", async () => {
      const { app, meter } = await streamingApp(streamOf(["a", "b"], usageOf(1_000_000, 500_000)));
      const events: ExecutionStreamEvent[] = [];

      await execute(app, ChatStart, { text: "hi" }, { onStream: (e) => events.push(e) });

      expect(events.some((e) => e.kind === StreamEventKind.TextDelta)).toBe(true);
      const collected = await collect(meter);
      const calls = collected.get("agboss.instance.models.calls")?.points ?? [];
      expect(calls).toHaveLength(1);
      expect(calls[0]?.attributes).toMatchObject({
        ...LABELS,
        operation: "agent",
        outcome: "succeeded",
      });
      const workflow = String(calls[0]?.attributes.workflow);
      expect(workflow).not.toBe("");
      expect(hist(collected, "agboss.instance.models.ttft").count).toBe(1);
      expect(hist(collected, "agboss.instance.models.call.duration").count).toBe(1);
      expect(
        valueOf(collected, "agboss.instance.models.tokens", { ...LABELS, workflow, kind: "input" }),
      ).toBe(1_000_000);
      expect(
        valueOf(collected, "agboss.instance.models.tokens", {
          ...LABELS,
          workflow,
          kind: "output",
        }),
      ).toBe(500_000);
      expect(valueOf(collected, "agboss.instance.models.spend", { ...LABELS, workflow })).toBe(2);
      await app.close();
    });

    it("a call that is not streamed has no ttft", async () => {
      const { app, meter } = await streamingApp(streamOf(["a"]));

      await execute(app, ChatStart, { text: "hi" });

      const collected = await collect(meter);
      expect(totalOf(collected, "agboss.instance.models.calls")).toBe(1);
      expect(collected.has("agboss.instance.models.ttft")).toBe(false);
      await app.close();
    });

    it("no label of any metric carries an id, a tenant or a message", async () => {
      const { app, meter } = await streamingApp(streamOf(["a"]));

      await execute(
        app,
        ChatStart,
        { text: "a private message" },
        { tenant: { tenantId: "acme-secret" } },
      );

      const text = JSON.stringify([...(await collect(meter)).values()].map((m) => m.points));
      expect(text).not.toContain("acme-secret");
      expect(text).not.toContain("private message");
      await app.close();
    });

    it("a primary that fails over: the failed call, the fallback's own call and spend under its provider and model, the fallback, the breaker's transition and its state", async () => {
      const backup: SseServer = await sseServer([sseStreamOf(["from", " backup"])]);
      servers.push(backup);
      const meter = instanceMeter();
      const app = await transportApp(TransportStreamFallbackApplication, {
        client: new ScriptedBedrockClient([]),
        clock: new VirtualClock(),
        send: backup.send,
        overrides: new Map([
          [
            StreamSdkClient,
            new ScriptedStreamClient([
              failingFirst(new ModelProviderFailureError({ failure: ModelFailure.ServerError })),
            ]),
          ],
        ]),
        meterProvider: meter.provider,
      });

      await execute(app, ChatStart, { text: "hi" }, { onStream: () => undefined });

      const collected = await collect(meter);
      const calls = (collected.get("agboss.instance.models.calls")?.points ?? []).map((p) => ({
        provider: p.attributes.provider,
        model: p.attributes.model,
        outcome: p.attributes.outcome,
      }));
      expect(calls).toEqual(
        expect.arrayContaining([
          {
            provider: "stream-fallback-1311-model-provider",
            model: "stream-f/model",
            outcome: "failed",
          },
          { provider: "backup-385-model-provider", model: "backup/claude", outcome: "succeeded" },
        ]),
      );
      expect(
        (collected.get("agboss.instance.models.spend")?.points ?? []).map(
          (p) => p.attributes.provider,
        ),
      ).toEqual(["backup-385-model-provider"]);
      expect(
        collected.get("agboss.instance.models.fallbacks")?.points.map((p) => p.attributes),
      ).toEqual([
        {
          from_provider: "stream-fallback-1311-model-provider",
          to_provider: "backup-385-model-provider",
          from_model: "stream-f/model",
          to_model: "backup/claude",
          reason: "failed",
        },
      ]);
      expect(
        valueOf(collected, "agboss.instance.models.circuit.transitions", {
          provider: "stream-fallback-1311-model-provider",
          from: "closed",
          to: "open",
        }),
      ).toBe(1);
      expect(
        valueOf(collected, "agboss.cluster.models.circuit.state", {
          provider: "stream-fallback-1311-model-provider",
          state: "open",
        }),
      ).toBe(1);
      expect(
        valueOf(collected, "agboss.cluster.models.circuit.state", {
          provider: "stream-fallback-1311-model-provider",
          state: "closed",
        }),
      ).toBe(0);
      await app.close();
    });

    it("after app.close() the gauges' callbacks read no store", async () => {
      const { app, meter } = await streamingApp(streamOf(["a"]));
      await execute(app, ChatStart, { text: "hi" });
      await app.close();

      const collected = await collect(meter);

      expect(collected.has("agboss.cluster.models.circuit.state")).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    });
  },
);
