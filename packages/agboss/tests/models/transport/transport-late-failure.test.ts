/**
 * #1619: a call whose caller had left starts its attempt under a signal that has already aborted; the transport's own
 * failure of that attempt is handled, never an unhandled rejection that ends the process. A caller that leaves while the
 * call waits to be retried gets no further attempt (#1399).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelFailure, ModelProviderFailureError, RetryPolicy } from "../../../src/models/index.js";
import type { AttemptCarrier } from "../../../src/models/calls/model-call.js";
import { runModelCall } from "../../../src/models/calls/attempt-runner.js";
import { transportCarrier } from "../../../src/models/transport/transport-carrier.js";
import { transportStreamCarrier } from "../../../src/models/transport/transport-stream.js";
import type { ModelProviderRequest } from "../../../src/models/transport/transport.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { minutes, seconds } from "../../../src/units/index.js";

const request: Omit<ModelProviderRequest, "signal"> = {
  model: "m",
  messages: [],
  tools: [],
  temperature: 0,
  maxTokens: 10,
} as never;

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const unhandled: unknown[] = [];
const note = (reason: unknown): void => {
  unhandled.push(reason);
};

beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", note);
});
afterEach(() => {
  process.off("unhandledRejection", note);
});

/** The transport's failure: a server error first, then what an SDK throws for a signal that has aborted. */
const failing = () => {
  const signals: boolean[] = [];
  const fail = (signal: AbortSignal): Promise<never> => {
    signals.push(signal.aborted);
    return Promise.reject(
      signal.aborted
        ? new Error("the SDK's own abort error")
        : new ModelProviderFailureError({ failure: ModelFailure.ServerError }),
    );
  };
  return { signals, fail };
};

/** The call through its retries, its caller gone before it, or while it waits for the second attempt. */
async function leftCall<T>(
  when: "before the call" | "before the retry",
  clock: VirtualClock,
  carrierOf: (caller: AbortSignal) => AttemptCarrier<T>,
): Promise<unknown> {
  const caller = new AbortController();
  if (when === "before the call") caller.abort(new Error("the caller left"));
  const call = runModelCall(
    {
      provider: "p",
      timeout: seconds(30),
      maxStreamDuration: minutes(5),
      retryPolicy: RetryPolicy.exponential({
        maxAttempts: 2,
        initialDelay: seconds(1),
        maxDelay: seconds(1),
        jitter: false,
        retryOn: [ModelFailure.ServerError],
      }),
      clock,
    },
    carrierOf(caller.signal),
    caller.signal,
  ).catch((error: unknown) => error);
  await nextTurn();
  caller.abort(new Error("the caller left"));
  await clock.advance(seconds(1));
  const error = await call;
  await nextTurn();
  return error;
}

describe.each([
  // the attempt starts under a signal that has aborted
  ["before the call", [true]],
  // the first attempt failed under a live one, and no second is made
  ["before the retry", [false]],
] as const)("#1619: a call whose caller left %s", (when, attempts) => {
  it("complete(): its late failure is handled, and the call ends with the caller's reason", async () => {
    const { signals, fail } = failing();

    const error = await leftCall(when, new VirtualClock(), (caller) =>
      transportCarrier(({ signal }) => fail(signal), request, caller, "p"),
    );

    expect(signals).toEqual(attempts);
    expect(error).toEqual(new Error("the caller left"));
    expect(unhandled).toEqual([]);
  });

  it("stream(): its late failure is handled too", async () => {
    const { signals, fail } = failing();
    const clock = new VirtualClock();
    const limits = {
      provider: "p",
      clock,
      timeout: seconds(30),
      maxStreamDuration: minutes(5),
      breaker: undefined,
    };

    const error = await leftCall(when, clock, (caller) =>
      transportStreamCarrier(
        ({ signal }) => ({
          textStream: { [Symbol.asyncIterator]: () => ({ next: () => fail(signal) }) },
          result: new Promise<never>(() => undefined),
        }),
        request,
        caller,
        limits,
      ),
    );

    expect(signals).toEqual(attempts);
    expect(error).toEqual(new Error("the caller left"));
    expect(unhandled).toEqual([]);
  });
});
