/**
 * #1745: a model call's attempts over HTTP, piece by piece — the provider's fetch (`resilientFetch`), one attempt
 * (`attemptOnce`), the circuit breaker, the refusal of an input and the abort of a wait. Each case pins one rule the
 * `model-calls` mutation shard mutates.
 */
import { getEventListeners } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRateLimitRepository } from "../../src/infrastructure/rate-limit.repository.js";
import {
  bodyTextOf,
  refusalMeaningOf,
  refusalOfResponse,
  refusedKindOf,
} from "../../src/models/calls/input-refusal.js";
import { attemptOnce, ticketOf, type AttemptCarrier } from "../../src/models/calls/model-call.js";
import { runModelCall } from "../../src/models/calls/attempt-runner.js";
import { sharedRoomFor } from "../../src/models/calls/shared-room.js";
import { partialSpendOf } from "../../src/models/transport/stream-partial.js";
import {
  isRenewedOnType,
  RENEWED_ON_TYPE,
  untilAborted,
} from "../../src/models/calls/per-attempt.js";
import { CircuitBreakerPolicy } from "../../src/models/circuit-breaker-policy.js";
import { CircuitBreaker, ModelCallError } from "../../src/models/circuit-breaker.js";
import { ModelFailure, RateLimitPolicy, RetryPolicy } from "../../src/models/index.js";
import { resilientFetch, type ResilienceOptions } from "../../src/models/resilient-fetch.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { instanceCalls } from "./gateway.js";
import { advanceUntil } from "./slow-provider.js";
import { milliseconds } from "./time.js";

const URL = "https://provider.test/v1/chat/completions";

/** A body that records whether it was cancelled. */
function cancellable(text: string) {
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { body, state };
}

/** A provider that answers `replies` in order (the last repeats), honouring the attempt's signal. */
function providerOf(replies: readonly (() => Response)[]) {
  const sent: RequestInit[] = [];
  const send = (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.signal?.aborted === true) return Promise.reject(init.signal.reason as Error);
    sent.push(init ?? {});
    const reply = replies[Math.min(sent.length - 1, replies.length - 1)];
    return Promise.resolve(reply === undefined ? new Response("", { status: 500 }) : reply());
  };
  return { send, sent };
}

const breakerOf = (clock: VirtualClock, failureThreshold = 2, provider = "unit-provider") =>
  instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
    provider,
    CircuitBreakerPolicy.fixed({
      failureThreshold,
      failureWindow: minutes(10),
      openDuration: seconds(60),
    }),
  );

const clientOf = (
  send: ReturnType<typeof providerOf>["send"],
  options: Partial<ResilienceOptions> = {},
) =>
  resilientFetch(
    {
      provider: "unit-provider",
      timeout: seconds(5),
      maxStreamDuration: minutes(1),
      clock: new VirtualClock(),
      ...options,
    },
    send,
  );

const POST = { method: "POST", body: "{}" };
const frame = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`;
const delta = frame({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] });
const finish = frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
const sse = (body: ConstructorParameters<typeof Response>[0]) =>
  new Response(body, { headers: { "content-type": "text/event-stream" } });

describe("#1745 the provider's fetch: what an answer is", () => {
  it("an answer with no content type is a plain answer, read whole", async () => {
    const provider = providerOf([() => new Response("plain", { headers: {} })]);
    const response = await clientOf(provider.send)(URL, POST);

    expect(response.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
    expect(await response.text()).toBe("plain");
  });

  it("labels a bodyless-header markup answer as text/html only when it opens with < in the first 64 bytes", async () => {
    const raw = (text: string, contentType?: string) => {
      const headers = new Headers();
      if (contentType !== undefined) headers.set("content-type", contentType);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers });
    };
    const cases: [string, string | undefined, string | null][] = [
      ["   <html>", undefined, "text/html"],
      ["<html>", undefined, "text/html"],
      [`${" ".repeat(64)}<`, undefined, null],
      ['{"a":"<b/>"}', undefined, null],
      ['{"ok":true}', undefined, null],
      ["<html>", "application/json", "application/json"],
    ];
    for (const [text, given, expected] of cases) {
      const response = await clientOf(providerOf([() => raw(text, given)]).send)(URL, POST);
      expect(response.headers.get("content-type")).toBe(expected);
    }
  });

  it("does not attach partial spend to a failed status or an HTML page whose body fails", async () => {
    const failingStream = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("cut"));
        },
      });
    const pageFailure = await clientOf(
      providerOf([
        () =>
          new Response(failingStream(), { status: 200, headers: { "content-type": "text/html" } }),
      ]).send,
    )(URL, POST).catch((error: unknown) => error);
    const statusFailure = await clientOf(
      providerOf([
        () =>
          new Response(failingStream(), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
      ]).send,
    )(URL, POST).catch((error: unknown) => error);
    const jsonPage = await clientOf(
      providerOf([
        () =>
          new Response(failingStream(), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ]).send,
    )(URL, POST).catch((error: unknown) => error);

    expect(partialSpendOf(pageFailure)).toBeUndefined();
    expect(partialSpendOf(statusFailure)).toBeUndefined();
    expect(partialSpendOf(jsonPage)).toBeDefined();
  });

  it("does not retry or record a breaker failure when send throws a retryable error after the caller signal aborted", async () => {
    const clock = new VirtualClock();
    const breaker = breakerOf(clock, 1);
    const caller = new AbortController();
    const abortErr = new TypeError("fetch failed");
    let calls = 0;
    const send = () => {
      calls += 1;
      caller.abort(abortErr);
      return Promise.reject(abortErr);
    };
    const client = clientOf(send, {
      clock,
      breaker,
      retryPolicy: RetryPolicy.fixed({
        maxAttempts: 3,
        delay: seconds(1),
        retryOn: [ModelFailure.NetworkError],
      }),
    });

    await expect(client(URL, { ...POST, signal: caller.signal })).rejects.toBe(abortErr);
    expect(calls).toBe(1);
    expect(await breaker.isOpen()).toBe(false);
  });

  it("a body-less answer (204) is the answer as it is", async () => {
    const provider = providerOf([() => new Response(null, { status: 204 })]);

    const response = await clientOf(provider.send)(URL, POST);

    expect(response.status).toBe(204);
  });

  it("a failure status is a failure even when it says it streams: the breaker counts it", async () => {
    const clock = new VirtualClock();
    const breaker = breakerOf(clock, 1);
    const provider = providerOf([
      () => new Response(delta, { status: 503, headers: { "content-type": "text/event-stream" } }),
    ]);

    const response = await clientOf(provider.send, { breaker, clock })(URL, POST);

    expect(response.status).toBe(503);
    expect(await breaker.isOpen()).toBe(true);
  });

  it("a streamed request answered with JSON is told as a stream; a failure's JSON stays JSON", async () => {
    const streamed = { method: "POST", body: JSON.stringify({ stream: true }) };
    const ok = providerOf([
      () =>
        Response.json({
          choices: [
            { index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" },
          ],
        }),
    ]);
    const down = providerOf([() => Response.json({ error: { message: "down" } }, { status: 503 })]);

    const answer = await clientOf(ok.send)(URL, streamed);
    const failed = await clientOf(down.send)(URL, streamed);

    expect(answer.headers.get("content-type")).toContain("text/event-stream");
    expect(failed.headers.get("content-type")).toContain("application/json");
    expect(await failed.json()).toEqual({ error: { message: "down" } });
  });
});

describe("#1745 the provider's fetch: a stream's end told to the breaker", () => {
  it("a stream read to its end is a success: the failures counted before are forgotten", async () => {
    const clock = new VirtualClock();
    const breaker = breakerOf(clock, 2);
    const provider = providerOf([
      () => new Response("down", { status: 503 }),
      () => sse(delta + finish + "data: [DONE]\n\n"),
      () => new Response("down", { status: 503 }),
    ]);
    const client = clientOf(provider.send, { breaker, clock });

    await client(URL, POST);
    await (await client(URL, POST)).text();
    await client(URL, POST);

    expect(await breaker.isOpen()).toBe(false);
  });

  it("a stream that ends before it is complete is a failure", async () => {
    const clock = new VirtualClock();
    const breaker = breakerOf(clock, 1);
    const provider = providerOf([() => sse(delta)]);

    const response = await clientOf(provider.send, { breaker, clock })(URL, POST);
    await response.text().catch(() => undefined);

    expect(await breaker.isOpen()).toBe(true);
  });

  it("without a breaker a stream's end, complete or cut, tells nobody and fails nothing", async () => {
    const provider = providerOf([() => sse(delta + finish + "data: [DONE]\n\n"), () => sse(delta)]);
    const client = clientOf(provider.send);

    expect(await (await client(URL, POST)).text()).toContain("[DONE]");
    await expect((await client(URL, POST)).text()).rejects.toThrow(
      "the stream ended before it was complete",
    );
  });

  it("a stream the caller aborted is no failure of the provider's", async () => {
    const clock = new VirtualClock();
    const breaker = breakerOf(clock, 1);
    const caller = new AbortController();
    let fail: (error: Error) => void = () => undefined;
    const failed = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    let sentFirst = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sentFirst) {
          sentFirst = true;
          controller.enqueue(new TextEncoder().encode(delta));
          return;
        }
        await failed;
      },
    });
    const provider = providerOf([() => sse(body)]);

    const response = await clientOf(provider.send, { breaker, clock })(URL, {
      ...POST,
      signal: caller.signal,
    });
    const reading = response.text().catch(() => undefined);
    caller.abort(new Error("the caller left"));
    fail(new Error("the connection was closed"));
    await reading;

    expect(await breaker.isOpen()).toBe(false);
  });
});

describe("#1745 the attempt runner", () => {
  it("an open breaker refuses the call with model.circuit-open, naming the provider", async () => {
    const clock = new VirtualClock();
    const breaker = breakerOf(clock, 1);
    const provider = providerOf([() => new Response("down", { status: 503 })]);
    const client = clientOf(provider.send, { breaker, clock });
    await client(URL, POST);

    const refused = await client(URL, POST).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(ModelCallError);
    expect((refused as ModelCallError).message).toBe(
      "model.circuit-open: unit-provider is failing; calls are paused",
    );
    expect(provider.sent).toHaveLength(1);
  });

  it("a provider's own refusal (401) without a breaker is the answer as it is", async () => {
    const provider = providerOf([() => new Response("no key", { status: 401 })]);

    const response = await clientOf(provider.send)(URL, POST);

    expect(response.status).toBe(401);
  });

  it("a wrong request (400) is no success: it forgets no failure counted before", async () => {
    const clock = new VirtualClock();
    const breaker = breakerOf(clock, 2);
    const provider = providerOf([
      () => new Response("down", { status: 503 }),
      () => Response.json({ error: { message: "bad field" } }, { status: 400 }),
      () => new Response("down", { status: 503 }),
    ]);
    const client = clientOf(provider.send, { breaker, clock });

    for (let call = 0; call < 3; call += 1) await client(URL, POST);

    expect(await breaker.isOpen()).toBe(true);
  });

  it("a plain answer is a success: it forgets the failures counted before", async () => {
    const clock = new VirtualClock();
    const breaker = breakerOf(clock, 2);
    const provider = providerOf([
      () => new Response("down", { status: 503 }),
      () => Response.json({ ok: true }),
      () => new Response("down", { status: 503 }),
    ]);
    const client = clientOf(provider.send, { breaker, clock });

    for (let call = 0; call < 3; call += 1) await client(URL, POST);

    expect(await breaker.isOpen()).toBe(false);
  });

  it("an answer that is retried is dropped: its body is cancelled, a body-less one too", async () => {
    const clock = new VirtualClock();
    const first = cancellable("busy");
    const provider = providerOf([
      () => new Response(first.body, { status: 503 }),
      () => new Response(null, { status: 503 }),
      () => Response.json({ ok: true }),
    ]);
    const client = clientOf(provider.send, {
      clock,
      retryPolicy: RetryPolicy.fixed({
        maxAttempts: 3,
        delay: seconds(1),
        retryOn: [ModelFailure.ServerError],
      }),
    });

    const response = await advanceUntil(clock, client(URL, POST));

    expect(response.status).toBe(200);
    expect(first.state.cancelled).toBe(true);
  });

  it("a streamed answer that fails at its first event and is retried is dropped: its body is cancelled", async () => {
    const clock = new VirtualClock();
    const state = { cancelled: false };
    const failing = () =>
      sse(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(frame({ error: { message: "overloaded", code: 503 } })),
            );
          },
          cancel() {
            state.cancelled = true;
          },
        }),
      );
    const provider = providerOf([failing, () => sse(delta + finish + "data: [DONE]\n\n")]);
    const client = clientOf(provider.send, {
      clock,
      retryPolicy: RetryPolicy.fixed({
        maxAttempts: 2,
        delay: seconds(1),
        retryOn: [ModelFailure.ServerError],
      }),
    });

    const response = await advanceUntil(clock, client(URL, POST));

    expect(await response.text()).toContain("[DONE]");
    expect(state.cancelled).toBe(true);
  });

  it("a retry waits the policy's jittered delay drawn from the provider's own random", async () => {
    const clock = new VirtualClock();
    const provider = providerOf([
      () => new Response("down", { status: 503 }),
      () => Response.json({ ok: true }),
    ]);
    const client = clientOf(provider.send, {
      clock,
      random: () => 0,
      retryPolicy: RetryPolicy.exponential({
        maxAttempts: 2,
        initialDelay: seconds(10),
        maxDelay: seconds(10),
        jitter: true,
        retryOn: [ModelFailure.ServerError],
      }),
    });

    const call = client(URL, POST);
    await clock.advance(milliseconds(5_001));

    expect(provider.sent).toHaveLength(2);
    expect((await call).status).toBe(200);
  });

  it("a 429 without Retry-After pauses the queue for the policy's delay, drawn from the provider's random", async () => {
    const clock = new VirtualClock();
    const gate = instanceCalls(clock, new InMemoryDatabase(), "instance-1").gateOf(
      "unit-provider",
      RateLimitPolicy.of({ maxConcurrentCalls: 4 }),
    );
    const provider = providerOf([
      () => new Response("slow down", { status: 429 }),
      () => Response.json({ ok: true }),
    ]);
    const client = clientOf(provider.send, {
      clock,
      random: () => 0,
      ...(gate === undefined ? {} : { gate }),
      retryPolicy: RetryPolicy.exponential({
        maxAttempts: 2,
        initialDelay: seconds(10),
        maxDelay: seconds(10),
        jitter: true,
        retryOn: [ModelFailure.RateLimited],
      }),
    });

    const call = client(URL, POST);
    await clock.advance(milliseconds(5_001));

    expect(provider.sent).toHaveLength(2);
    expect((await call).status).toBe(200);
  });
});

describe("#1745 one attempt", () => {
  const carrierOf = (held: { count: number }): AttemptCarrier<string> => ({
    send: () => Promise.resolve({ kind: "answered", answer: "answer" }),
    hold: (answer) => {
      held.count += 1;
      return answer;
    },
    drop: () => Promise.resolve(),
  });

  it("without a gate the answer is given as it is: no room to hold", async () => {
    const held = { count: 0 };
    const clock = new VirtualClock();

    const attempt = await attemptOnce(
      carrierOf(held),
      { gate: undefined, timeout: seconds(5), maxStreamDuration: minutes(1), clock },
      undefined,
    );

    expect(attempt).toEqual({ kind: "answered", answer: "answer" });
    expect(held.count).toBe(0);
  });

  it("the caller's abort reaches the request while it is sent", async () => {
    const clock = new VirtualClock();
    const caller = new AbortController();
    const reason = new Error("the caller left");
    const send = (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted === true) reject(signal.reason as Error);
        signal?.addEventListener("abort", () => {
          reject(signal.reason as Error);
        });
      });
    const call = clientOf(send, { clock })(URL, { ...POST, signal: caller.signal });

    caller.abort(reason);

    await expect(advanceUntil(clock, call, milliseconds(100), 3)).rejects.toBe(reason);
  });

  it.each([0, 1.5])(
    "a tenant weight of %s is refused, naming it and the tenant",
    async (weight) => {
      const spec = {
        execution: { tenant: { tenantId: "acme" }, signal: new AbortController().signal },
      } as never;

      await expect(runInFrame(spec, async () => ticketOf(undefined, () => weight))).rejects.toThrow(
        new ConfigError.RateLimitPolicy({
          message: `tenantWeight gave ${String(weight)} for tenant "acme": it must be an integer ≥ 1`,
        }),
      );
    },
  );
});

describe("#1745 a wait under a signal", () => {
  it("a signal aborted with no error rejects with one that says the request was aborted", async () => {
    const signal = new AbortController();
    signal.abort("no reason given");

    await expect(untilAborted(new Promise(() => undefined), signal.signal)).rejects.toThrow(
      "the request was aborted",
    );
  });

  it("work that fails after a wait under an aborted signal is handled: no unhandled rejection of the process", async () => {
    const unhandled: unknown[] = [];
    const note = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", note);
    try {
      const work = Promise.reject(new Error("late"));
      await expect(
        untilAborted(work, AbortSignal.abort(new Error("the call ended"))),
      ).rejects.toThrow("the call ended");
      await nextTurn();
    } finally {
      process.off("unhandledRejection", note);
    }
    expect(unhandled).toEqual([]);
  });

  it("the wait leaves no listener on the signal: neither once it settles nor once it aborted", async () => {
    const settles = new AbortController();
    await untilAborted(Promise.resolve(1), settles.signal);
    await nextTurn();
    expect(getEventListeners(settles.signal, "abort")).toHaveLength(0);

    const aborts = new AbortController();
    const waiting = untilAborted(new Promise(() => undefined), aborts.signal).catch(
      () => undefined,
    );
    expect(getEventListeners(aborts.signal, "abort")).toHaveLength(1);
    aborts.abort(new Error("stop"));
    await waiting;
    expect(getEventListeners(aborts.signal, "abort")).toHaveLength(0);
  });
});

describe("#1745 the circuit breaker", () => {
  it("a framework call error says its code and message, keeps its cause and is named", () => {
    const cause = new Error("root");
    const error = new ModelCallError({
      code: "model.circuit-open",
      provider: "p",
      message: "m",
      cause,
    });

    expect(error.name).toBe("ModelCallError");
    expect(error.message).toBe("model.circuit-open: m");
    expect(error.cause).toBe(cause);
  });

  it("each provider's breaker keeps its own failures, opens in a row and probes", async () => {
    const clock = new VirtualClock();
    const database = new InMemoryDatabase();
    const calls = instanceCalls(clock, database, "instance-1");
    const policy = CircuitBreakerPolicy.exponential({
      failureThreshold: 2,
      failureWindow: minutes(10),
      initialOpenDuration: seconds(10),
      maxOpenDuration: minutes(10),
      jitter: false,
      halfOpenProbes: 1,
    });
    const a = calls.breakerOf("provider-a", policy);
    const b = calls.breakerOf("provider-b", policy);

    // failures: one each is under the threshold of each
    await a.recordFailure();
    await b.recordFailure();
    expect([await a.isOpen(), await b.isOpen()]).toEqual([false, false]);

    // opens in a row: a opens twice, b's first open is its first
    await a.recordFailure();
    await clock.advance(seconds(11));
    expect(await a.admit()).toBe("probe");
    await a.recordFailure();
    await b.recordFailure();
    await clock.advance(seconds(11));
    expect([await a.isOpen(), await b.isOpen()]).toEqual([true, false]);

    // probes: b's probe slot is its own while a's is taken
    expect(await b.admit()).toBe("probe");
  });

  it("each provider's half-open breaker has its own probe slots", async () => {
    const clock = new VirtualClock();
    const calls = instanceCalls(clock, new InMemoryDatabase(), "instance-1");
    const policy = CircuitBreakerPolicy.fixed({
      failureThreshold: 1,
      failureWindow: minutes(10),
      openDuration: seconds(10),
      halfOpenProbes: 1,
    });
    const a = calls.breakerOf("provider-a", policy);
    const b = calls.breakerOf("provider-b", policy);
    await a.recordFailure();
    await b.recordFailure();
    await clock.advance(seconds(11));

    expect(await a.admit()).toBe("probe");
    expect(await b.admit()).toBe("probe");
    expect(await a.admit()).toBe("refused");
  });

  it("a success while closed changes nothing and tells nobody; a late success while open keeps it open", async () => {
    const clock = new VirtualClock();
    const told: unknown[] = [];
    const breaker = new CircuitBreaker(
      "told-provider",
      CircuitBreakerPolicy.fixed({
        failureThreshold: 1,
        failureWindow: minutes(10),
        openDuration: seconds(60),
      }),
      {
        rateLimits: new InMemoryRateLimitRepository(
          clock,
          applicationContextOf({
            name: "unit-application",
            version: "1.0.0",
            instanceId: "instance-1",
            startedAt: clock.now(),
          }),
          new InMemoryDatabase(),
        ),
        clock,
        onTransition: (transition) => told.push(transition),
      },
    );

    expect(await breaker.recordSuccess()).toBeUndefined();
    await breaker.recordFailure();
    expect(await breaker.recordSuccess()).toBeUndefined();

    expect(await breaker.isOpen()).toBe(true);
    expect(told).toEqual([{ from: "closed", to: "open" }]);
  });
});

describe("#1745 runModelCall undo guard and sharedRoomFor", () => {
  it("refuses a model call during a re-run for undo, naming the provider", async () => {
    const carrier: AttemptCarrier<string> = {
      send: () => Promise.resolve({ kind: "answered", answer: "ok" }),
      hold: (answer) => answer,
      drop: () => Promise.resolve(),
    };
    await expect(
      runInFrame(
        {
          execution: {
            executionId: "e1",
            tenant: {},
            signal: new AbortController().signal,
            lease: { scopeKey: "s", tenantId: "t", leaseExecutionId: "l", token: 1 },
          },
          step: { isForUndo: true },
        } as never,
        () =>
          runModelCall(
            {
              provider: "unit-provider",
              timeout: seconds(5),
              maxStreamDuration: minutes(1),
              clock: new VirtualClock(),
            },
            carrier,
            undefined,
          ),
      ),
    ).rejects.toThrow("a model call to unit-provider");
  });

  it("sharedRoomFor omits lease without maxConcurrentCalls and includes lease with it", async () => {
    const clock = new VirtualClock();
    const rateLimits = instanceCalls(clock, new InMemoryDatabase(), "instance-1").rateLimits;
    const keys = { slots: "s", calls: "c", tokens: "t", cooldown: "d" };
    const noLease = await sharedRoomFor(
      { rateLimits, policy: RateLimitPolicy.of({ perMinute: { calls: 2 } }), keys },
      { isSettled: () => false },
    );
    const withLease = await sharedRoomFor(
      { rateLimits, policy: RateLimitPolicy.of({ maxConcurrentCalls: 2 }), keys },
      { isSettled: () => false },
    );

    expect(noLease).toStrictEqual({ kind: "granted" });
    expect(withLease.kind).toBe("granted");
    expect("lease" in withLease && withLease.lease !== undefined).toBe(true);
  });
});

describe("#1745 the refusal of an input", () => {
  const refused = (body: unknown, status = 400) => refusedKindOf(status, JSON.stringify(body));

  it.each([400, 404, 422])("a %i can say the model cannot take an input", (status) => {
    expect(refused({ error: { message: "does not support image input" } }, status)).toBe("image");
  });

  it.each([401, 413, 500])("a %i never does", (status) => {
    expect(refused({ error: { message: "does not support image input" } }, status)).toBeUndefined();
  });

  it.each([
    ["does not support audio input", "audio"],
    ["does not support video input", "video"],
    ["does not support pdf input", "file"],
    ["does not support images input", "image"],
    ["No endpoints found matching input modalities: image", "image"],
    ["The modality image is not yet supported", "image"],
  ])("%s → %s", (message, kind) => {
    expect(refused({ error: { message } })).toBe(kind);
  });

  it("a code says it as well as a message, read apart from what is not text", () => {
    expect(refused({ error: { message: "image", code: "unsupported_content" } })).toBe("image");
    expect(refused({ error: { message: "the model does not take", code: "input" } })).toBe("file");
    expect(refused({ error: { message: ["does not support image input"] } })).toBeUndefined();
  });

  it("a body that is no JSON, or has no error, says nothing", () => {
    expect(refusedKindOf(400, "does not support image input")).toBeUndefined();
    expect(refusedKindOf(400, "null")).toBeUndefined();
    expect(refused({ message: "does not support image input" })).toBeUndefined();
  });

  const refusal = (body: string | undefined, kind: string) =>
    refusalOfResponse(
      Response.json({ error: { message: `does not support ${kind} input` } }, { status: 400 }),
      { provider: "p", body },
    );

  it.each([
    ["image", '{"model":"m","url":"data:image/png;base64,AA"}', "image/png"],
    ["video", '{"model":"m","url":"data:video/mp4;base64,AA"}', "video/mp4"],
    ["pdf", '{"model":"m","file_data":"data:application/pdf;base64,AA"}', "application/pdf"],
    ["audio", '{"model":"m","format":"wav"}', "audio/wav"],
    ["audio", '{"model":"m","file_data":"data:audio/mpeg;base64,AA"}', "audio/mpeg"],
    ["audio", '{"model":"m"}', "unknown"],
    ["image", '{"model":"m","file_data":"data:image/png;base64,AA"}', "unknown"],
    ["pdf", '{"model":"m","url":"data:application/pdf;base64,AA","format":"wav"}', "unknown"],
  ])("a %s part's media type is read from the request: %s", async (kind, body, mediaType) => {
    const error = await refusal(body, kind);

    expect(error?.mediaType).toBe(mediaType);
    expect(error?.model).toBe("m");
  });

  it("a request with no model or no body still names the refused kind", async () => {
    const noModel = await refusal('{"url":"data:image/png;base64,AA"}', "image");
    const noBody = await refusal(undefined, "image");

    expect(noModel?.message).toBe(
      "model.unsupported-input:  cannot take a image part (image/png): the provider refused it",
    );
    expect(noModel?.model).toBe("");
    expect(noBody?.mediaType).toBe("unknown");
  });

  it("a body read under a bound: whole, within it, or empty past it", async () => {
    expect(await bodyTextOf(new Response("abcd"), undefined)).toBe("abcd");
    expect(await bodyTextOf(new Response("abcd"), 4)).toBe("abcd");
    expect(await bodyTextOf(new Response("abcde"), 4)).toBe("");
  });
});

describe("#1609: a refusal its caller renews its credential on", () => {
  const renewing = {
    [RENEWED_ON_TYPE]: (type: string) => type === "ExpiredTokenException",
  } as RequestInit;
  const forbidden = (type: string | undefined, body: string | ReadableStream = "{}") =>
    new Response(body, {
      status: 403,
      headers: type === undefined ? {} : { "x-amzn-errortype": type },
    });

  it("is one of the exception types the request names, and of no request that names none", () => {
    expect(isRenewedOnType(renewing, "ExpiredTokenException")).toBe(true);
    expect(isRenewedOnType(renewing, "AccessDeniedException")).toBe(false);
    expect(isRenewedOnType(renewing, undefined)).toBe(false);
    expect(isRenewedOnType({}, "ExpiredTokenException")).toBe(false);
    expect(isRenewedOnType(undefined, "ExpiredTokenException")).toBe(false);
    const any = { [RENEWED_ON_TYPE]: () => true } as RequestInit;
    expect(isRenewedOnType(any, undefined)).toBe(false);
  });

  it("is the request's own; another caller's is the provider's", async () => {
    const expired = "UnrecognizedClientException";
    const init = { [RENEWED_ON_TYPE]: (type: string) => type === expired } as RequestInit;

    expect(await refusalMeaningOf(forbidden(expired), 403, init)).toBe("request");
    expect(await refusalMeaningOf(forbidden(expired), 403, undefined)).toBe("provider");
  });

  it("is read off the headers when the body breaks off", async () => {
    const broken = () =>
      new ReadableStream({
        pull: (controller) => {
          controller.error(new Error("cut"));
        },
      });

    expect(
      await refusalMeaningOf(forbidden("UnrecognizedClientException", broken()), 403, undefined),
    ).toBe("provider");
    expect(await refusalMeaningOf(forbidden(undefined, broken()), 403, undefined)).toBe("request");
  });
});
