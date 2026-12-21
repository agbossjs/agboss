/**
 * #1618 AC5: Bedrock's binary event stream under the provider's policies — a corrupt frame (CRC32 in the
 * prelude or the trailer), an exception frame, a stall past `timeout` and a trickle past `maxStreamDuration`
 * fail the call cleanly; a throttle before any content is retried under `RetryPolicy`; the breaker is settled;
 * what a stream had spent when it broke is charged (#1399).
 */
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { CircuitBreakerPolicy } from "../../../src/models/circuit-breaker-policy.js";
import { AwsEventStreamError } from "../../../src/cloud/aws-event-stream.js";
import {
  EventStreamError,
  StreamStalledError,
  StreamTooLongError,
} from "../../../src/models/calls/event-stream-guard.js";
import { BedrockError } from "../../../src/models/bedrock/bedrock-errors.js";
import { ModelFailure, RetryPolicy } from "../../../src/models/index.js";
import { resilientFetch } from "../../../src/models/resilient-fetch.js";
import { partialSpendOf } from "../../../src/models/transport/stream-partial.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { minutes, seconds } from "../../../src/units/index.js";
import { instanceCalls } from "../gateway.js";
import { advanceUntil } from "../slow-provider.js";
import { milliseconds } from "../time.js";
import {
  BASE_URL,
  END,
  START,
  chatOn,
  exceptionFrame,
  frame,
  joined,
  textFrames,
  type Sent,
} from "./bedrock.fixture.js";
import type { ProviderConnection } from "../../../src/models/handler.js";

type Step = { readonly after: number; readonly bytes: Uint8Array } | "stall";

/** A fetch answering with a binary event stream whose body plays `steps` on `clock`. */
function streamingFetch(
  clock: VirtualClock,
  scripts: readonly (readonly Step[])[],
  seen: { calls: number },
) {
  const send: typeof fetch = () => {
    const queue = [...(scripts[Math.min(seen.calls, scripts.length - 1)] ?? [])];
    seen.calls += 1;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = queue.shift();
        if (next === undefined) controller.close();
        else if (next === "stall") await new Promise<void>(() => undefined);
        else {
          await clock.sleep(milliseconds(next.after));
          controller.enqueue(next.bytes);
        }
      },
    });
    return Promise.resolve(
      new Response(body, {
        status: 200,
        headers: { "content-type": "application/vnd.amazon.eventstream" },
      }),
    );
  };
  return send;
}

const at = (bytes: Uint8Array, after = 0): Step => ({ after, bytes });
const retryAll = RetryPolicy.fixed({
  maxAttempts: 3,
  delay: milliseconds(0),
  retryOn: [ModelFailure.RateLimited, ModelFailure.ServerError, ModelFailure.NetworkError],
});

function setup(clock: VirtualClock, scripts: readonly (readonly Step[])[], opensAt = 1000) {
  const seen = { calls: 0 };
  const calls = instanceCalls(clock, new InMemoryDatabase(), "instance-1");
  const breaker = calls.breakerOf(
    "bedrock-test",
    CircuitBreakerPolicy.fixed({
      failureThreshold: opensAt,
      failureWindow: seconds(600),
      openDuration: seconds(600),
    }),
  );
  const fetchOf = resilientFetch(
    {
      provider: "bedrock-test",
      timeout: seconds(20),
      maxStreamDuration: minutes(1),
      retryPolicy: retryAll,
      breaker,
      clock,
    },
    streamingFetch(clock, scripts, seen),
  );
  const connection: ProviderConnection = {
    provider: "bedrock-test",
    baseUrl: BASE_URL,
    apiKey: undefined,
    parameters: { region: "us-east-1" },
    clock,
    fetch: fetchOf,
    send: fetchOf,
  };
  const run = (): Promise<unknown> =>
    chatOn(connection, { clock })
      .stream([new HumanMessage("hi")])
      .then(async (stream) => {
        const out: unknown[] = [];
        for await (const chunk of stream) out.push(chunk);
        return out;
      });
  return { seen, breaker, run };
}

const failureOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

const flip = (bytes: Uint8Array, index: number): Uint8Array => {
  const copy = bytes.slice();
  copy[index] = (copy[index] ?? 0) ^ 0x01;
  return copy;
};

/** The value a test's own setup is known to hold. */
function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("the fixture holds no such frame");
  return value;
}

describe("#1618 AC5: a corrupt frame fails the call", () => {
  it("a bit flipped in the prelude's checksum, before any content, is a failed attempt: retried, then the next answer is used", async () => {
    const clock = new VirtualClock();
    const good = [START(), ...textFrames("ok"), ...END()];
    const bad = [flip(START(), 9), ...textFrames("x")];
    const { run, seen } = setup(clock, [
      bad.map((bytes) => at(bytes)),
      good.map((bytes) => at(bytes)),
    ]);

    const chunks = await advanceUntil(clock, run());

    expect(seen.calls).toBe(2);
    expect((chunks as { text: string }[]).map((chunk) => chunk.text).join("")).toBe("ok");
  });

  it("a bit flipped in a trailer after the content began fails the call with the decoder's error, never a partial answer, and trips the breaker", async () => {
    const clock = new VirtualClock();
    const frames = [START(), ...textFrames("one", "two"), ...END()];
    // frames: start, block start, "one" (the first content), "two" — the corrupt one —, stop, …
    const delta = present(frames[3]);
    const corrupted = [
      ...frames.slice(0, 3),
      flip(delta, delta.byteLength - 1),
      ...frames.slice(4),
    ] as Uint8Array[];
    const { run, breaker, seen } = setup(clock, [corrupted.map((bytes) => at(bytes))], 1);

    const failure = await advanceUntil(clock, failureOf(run()));

    expect(failure).toBeInstanceOf(AwsEventStreamError);
    expect(seen.calls).toBe(1);
    expect(await breaker.isOpen()).toBe(true);
  });

  it("a frame length past the 16 MiB cap is refused before it is buffered", async () => {
    const clock = new VirtualClock();
    const huge = new Uint8Array(12);
    new DataView(huge.buffer).setUint32(0, 17 * 1024 * 1024);
    const { run } = setup(clock, [[at(huge)]]);

    const failure = await advanceUntil(clock, failureOf(run()));

    expect(failure).toBeInstanceOf(Error);
  });
});

describe("#1618 AC5: exception frames", () => {
  it("a throttlingException before any content is a rate limit: retried under the policy, and the answer after it is delivered", async () => {
    const clock = new VirtualClock();
    const { run, seen } = setup(clock, [
      [at(exceptionFrame("throttlingException"))],
      [START(), ...textFrames("after"), ...END()].map((bytes) => at(bytes)),
    ]);

    const chunks = await advanceUntil(clock, run());

    expect(seen.calls).toBe(2);
    expect((chunks as { text: string }[]).map((chunk) => chunk.text).join("")).toBe("after");
  });

  it.each(["serviceUnavailableException", "internalServerException"])(
    "%s before content is the server's failure and is retried",
    async (type) => {
      const clock = new VirtualClock();
      const { run, seen } = setup(clock, [
        [at(exceptionFrame(type))],
        [START(), ...textFrames("a"), ...END()].map((bytes) => at(bytes)),
      ]);

      await advanceUntil(clock, run());

      expect(seen.calls).toBe(2);
    },
  );

  it.each(["validationException", "accessDeniedException", "modelStreamErrorException"])(
    "%s is no failure of the provider's (a 4xx; the model's own for a 424): never retried, never counted against it",
    async (type) => {
      const clock = new VirtualClock();
      const { run, seen, breaker } = setup(clock, [[at(exceptionFrame(type, "bad request"))]], 1);

      const failure = await advanceUntil(clock, failureOf(run()));

      expect(failure).toBeInstanceOf(BedrockError);
      expect(failure).toMatchObject({ type });
      expect(seen.calls).toBe(1);
      expect(await breaker.isOpen()).toBe(false);
    },
  );

  it("a modelStreamErrorException mid-stream fails the call and charges the tokens already consumed (#1399); a 424 is the model's own, so the breaker stays closed", async () => {
    const clock = new VirtualClock();
    const { run, breaker, seen } = setup(
      clock,
      [
        [START(), ...textFrames("12345678"), exceptionFrame("modelStreamErrorException")].map(
          (bytes) => at(bytes),
        ),
      ],
      1,
    );

    const failure = await advanceUntil(clock, failureOf(run()));

    expect(failure).toBeInstanceOf(BedrockError);
    expect(failure).toMatchObject({ status: 424, type: "modelStreamErrorException" });
    expect(seen.calls).toBe(1);
    expect(await breaker.isOpen()).toBe(false);
    // 8 characters streamed: 2 output tokens; the input is the request's estimate, never nothing
    const spent = partialSpendOf(failure);
    expect(spent?.usage.outputTokens).toBe(2);
    expect(spent?.usage.inputTokens).toBeGreaterThan(0);
  });

  it("a stream that ends before its metadata frame is an incomplete call, charged what it had", async () => {
    const clock = new VirtualClock();
    const { run } = setup(clock, [
      [START(), ...textFrames("abcd"), frame("messageStop", { stopReason: "end_turn" })].map(
        (bytes) => at(bytes),
      ),
    ]);

    const failure = await advanceUntil(clock, failureOf(run()));

    expect(failure).toBeInstanceOf(EventStreamError);
    expect(partialSpendOf(failure)?.usage.outputTokens).toBe(1);
  });
});

describe("#1618 AC5: the stall and the ceiling", () => {
  it("a stream quiet for the provider's timeout after its first content fails as a StreamStalledError", async () => {
    const clock = new VirtualClock();
    const { run, breaker, seen } = setup(
      clock,
      [[at(START()), at(present(textFrames("a")[1])), "stall"]],
      1,
    );

    const failure = await advanceUntil(clock, failureOf(run()));

    expect(failure).toBeInstanceOf(StreamStalledError);
    expect(seen.calls).toBe(1);
    expect(await breaker.isOpen()).toBe(true);
  });

  it("a trickle that never stalls but runs past maxStreamDuration fails as a StreamTooLongError", async () => {
    const clock = new VirtualClock();
    const piece = frame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "." } });
    const trickle = Array.from({ length: 80 }, () => at(piece, 5_000));
    const { run } = setup(clock, [[at(START()), ...trickle]]);

    const failure = await advanceUntil(clock, failureOf(run()), seconds(1), 200);

    expect(failure).toBeInstanceOf(StreamTooLongError);
  });
});

describe("#1618 AC5: the whole stream in pieces of one byte", () => {
  it("is read to its end through the guard: every byte is a chunk", async () => {
    const clock = new VirtualClock();
    const all = joined([START(), ...textFrames("a", "b"), ...END()]);
    const { run } = setup(clock, [Array.from(all, (byte) => at(Uint8Array.of(byte)))]);

    const chunks = await advanceUntil(clock, run());

    expect((chunks as { text: string }[]).map((chunk) => chunk.text).join("")).toBe("ab");
  });
});

export type { Sent };
