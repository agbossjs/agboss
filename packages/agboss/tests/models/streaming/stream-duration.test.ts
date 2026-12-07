/**
 * #1462: the provider's `maxStreamDuration` is the TOTAL ceiling of a streamed answer, counted from
 * its request: a trickle of data a few seconds apart never trips the stall bound (`timeout`), this
 * one ends it as a timeout. Like a stall it is no retry (text is out), tells the breaker, and
 * closes the provider's connection.
 */
import { describe, expect, it } from "vitest";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { ModelFailure, RetryPolicy } from "../../../src/models/index.js";
import {
  StreamStalledError,
  StreamTooLongError,
} from "../../../src/models/calls/event-stream-guard.js";
import { failureOfError } from "../../../src/models/model-failure.js";
import { resilientFetch } from "../../../src/models/resilient-fetch.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { seconds, minutes, type Milliseconds } from "../../../src/units/index.js";
import { milliseconds } from "../time.js";
import { instanceCalls } from "../gateway.js";
import { advanceUntil } from "../slow-provider.js";
import { CircuitBreakerPolicy } from "../../../src/models/circuit-breaker-policy.js";

const encoder = new TextEncoder();
const URL = "http://duration.test/v1/chat/completions";
const frame = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`;
const delta = (content: string): string =>
  frame({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });

/** A server that writes `count` chunks, one every `gap` ms of the clock, then ends. */
function trickle(clock: VirtualClock, gap: number, count: number, seen: { cancelled: number }) {
  const send: typeof fetch = () => {
    let written = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (written === count) {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
          return;
        }
        await clock.sleep(milliseconds(gap));
        written += 1;
        controller.enqueue(encoder.encode(delta(`c${String(written)}`)));
      },
      cancel() {
        seen.cancelled += 1;
      },
    });
    return Promise.resolve(
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );
  };
  return send;
}

function clientOf(clock: VirtualClock, send: typeof fetch, maxStreamDuration: Milliseconds) {
  const calls = instanceCalls(clock, new InMemoryDatabase(), "instance-1");
  const breaker = calls.breakerOf(
    "duration-provider",
    CircuitBreakerPolicy.fixed({
      failureThreshold: 1,
      failureWindow: seconds(600),
      openDuration: seconds(600),
    }),
  );
  const fetchOf = resilientFetch(
    {
      provider: "duration-provider",
      timeout: seconds(20),
      maxStreamDuration,
      retryPolicy: RetryPolicy.fixed({
        maxAttempts: 3,
        delay: milliseconds(0),
        retryOn: [ModelFailure.Timeout],
      }),
      breaker,
      clock,
    },
    send,
  );
  const call = async (): Promise<string> => {
    const response = await fetchOf(URL, { method: "POST", body: "{}" });
    return await response.text();
  };
  return { call, breaker };
}

const failureOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

/** A server that writes `chunksBeforeStall` chunks every `gap` ms, then never writes again. */
function trickleThenStall(
  clock: VirtualClock,
  gap: number,
  chunksBeforeStall: number,
  seen: { cancelled: number },
): typeof fetch {
  return () => {
    let written = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (written === chunksBeforeStall) {
          await new Promise<void>(() => undefined);
          return;
        }
        await clock.sleep(milliseconds(gap));
        written += 1;
        controller.enqueue(encoder.encode(delta(`c${String(written)}`)));
      },
      cancel() {
        seen.cancelled += 1;
      },
    });
    return Promise.resolve(
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );
  };
}

describe("#1462: maxStreamDuration bounds a streamed answer in total", () => {
  it("a trickle with a chunk every 10 s (never 20 s quiet) fails as a timeout at the ceiling, once, never retried", async () => {
    const clock = new VirtualClock();
    const seen = { cancelled: 0 };
    const { call, breaker } = clientOf(clock, trickle(clock, 10_000, 1000, seen), minutes(1));

    const failure = await advanceUntil(clock, failureOf(call()), seconds(1), 120);

    expect(failure).toBeInstanceOf(StreamTooLongError);
    expect((failure as Error).message).toBe("the model's stream ran past its 60000 ms ceiling");
    expect(failureOfError(failure)).toBe(ModelFailure.Timeout);
    expect(seen.cancelled).toBe(1);
    expect(await breaker.isOpen()).toBe(true);
  });

  it("an answer that ends inside the ceiling succeeds, however many chunks it has", async () => {
    const clock = new VirtualClock();
    const seen = { cancelled: 0 };
    const { call } = clientOf(clock, trickle(clock, 10_000, 5, seen), minutes(1));

    const text = await advanceUntil(clock, call(), seconds(1), 120);

    expect(text).toContain('"c5"');
    expect(seen.cancelled).toBe(0);
  });

  it.each([
    [
      "stall arrives while ceiling still has room (totalLeft > stallLeft)",
      1,
      StreamStalledError,
      "the model's stream stalled: no data for 20000 ms",
    ],
    [
      "ceiling and stall expire at the exact same instant (totalLeft === stallLeft)",
      4,
      StreamTooLongError,
      "the model's stream ran past its 60000 ms ceiling",
    ],
  ] as const)(
    "distinguishes stall from ceiling when %s",
    async (_caseName, chunksBeforeStall, expectedClass, expectedMessage) => {
      const clock = new VirtualClock();
      const seen = { cancelled: 0 };
      const { call, breaker } = clientOf(
        clock,
        trickleThenStall(clock, 10_000, chunksBeforeStall, seen),
        minutes(1),
      );

      const failure = await advanceUntil(clock, failureOf(call()), seconds(1), 120);

      expect(failure).toBeInstanceOf(expectedClass);
      expect((failure as Error).message).toBe(expectedMessage);
      expect(seen.cancelled).toBe(1);
      expect(await breaker.isOpen()).toBe(true);
    },
  );
});
