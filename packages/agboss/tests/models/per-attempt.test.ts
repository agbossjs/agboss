/**
 * #1618 third review: a request that makes its headers for each attempt (`HEADERS_PER_ATTEMPT`) makes them outside
 * the attempt's timeout, under the caller's own signal; a failure to make them ends the call as it is — never
 * retried, never counted by the breaker, a half-open probe given back — and a caller's bound on the answer
 * (`ANSWER_BYTES_AT_MOST`) stops the provider's fetch reading at it, a request without one read whole.
 */
import { describe, expect, it, vi } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { CircuitBreakerPolicy } from "../../src/models/circuit-breaker-policy.js";
import { CircuitBreaker } from "../../src/models/circuit-breaker.js";
import { ModelFailure, RetryPolicy } from "../../src/models/index.js";
import {
  ANSWER_BYTES_AT_MOST,
  HEADERS_PER_ATTEMPT,
  resilientFetch,
  type PerAttemptRequestInit,
} from "../../src/models/resilient-fetch.js";
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { instanceCalls } from "./gateway.js";
import { advanceUntil } from "./slow-provider.js";

const URL = "https://provider.test/v1/call";

/** A provider that answers `replies` in order (the last repeats), honours the attempt's signal and records each request. */
function providerOf(replies: readonly (() => Response)[]) {
  const sent: Headers[] = [];
  const send = (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.signal?.aborted === true) return Promise.reject(init.signal.reason as Error);
    sent.push(new Headers(init?.headers));
    const reply = replies[Math.min(sent.length - 1, replies.length - 1)];
    return Promise.resolve(reply === undefined ? new Response("", { status: 500 }) : reply());
  };
  return { send, sent };
}

/** A body of `size` bytes in chunks of `chunk`, counting what was pulled from it. */
function countedBody(size: number, chunk: number) {
  const pulled = { bytes: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = Math.min(chunk, size - pulled.bytes);
      if (next <= 0) {
        controller.close();
        return;
      }
      pulled.bytes += next;
      controller.enqueue(new Uint8Array(next).fill(120));
    },
  });
  return { body, pulled };
}

function breakerOf(clock: VirtualClock): CircuitBreaker {
  return instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
    "per-attempt-provider",
    CircuitBreakerPolicy.fixed({
      failureThreshold: 1,
      failureWindow: minutes(10),
      openDuration: seconds(60),
    }),
  );
}

/** The provider's fetch with a 5 s attempt timeout, three attempts on any failure, and `breaker`. */
function clientOf(
  send: ReturnType<typeof providerOf>["send"],
  clock: VirtualClock,
  breaker?: CircuitBreaker,
) {
  return resilientFetch(
    {
      provider: "per-attempt-provider",
      timeout: seconds(5),
      maxStreamDuration: minutes(1),
      retryPolicy: RetryPolicy.fixed({
        maxAttempts: 3,
        delay: seconds(1),
        retryOn: [ModelFailure.ServerError, ModelFailure.Timeout, ModelFailure.NetworkError],
      }),
      ...(breaker === undefined ? {} : { breaker }),
      clock,
    },
    send,
  );
}

/** A request whose headers `make` makes for each attempt. */
const perAttempt = (make: () => Promise<Headers>): PerAttemptRequestInit => ({
  method: "POST",
  body: "{}",
  [HEADERS_PER_ATTEMPT]: make,
});

const outage = (): ModelProviderFailureError =>
  new ModelProviderFailureError({ failure: ModelFailure.ServerError });

describe("#1618 review 3 (item 3): the headers are made outside the attempt's timeout", () => {
  it("a credential service slower than the model's timeout is not the model's timeout", async () => {
    const clock = new VirtualClock();
    const provider = providerOf([() => Response.json({ ok: true })]);
    const client = clientOf(provider.send, clock);

    const response = await advanceUntil(
      clock,
      client(
        URL,
        perAttempt(async () => {
          await clock.sleep(seconds(10));
          return new Headers({ authorization: "signed" });
        }),
      ),
    );

    expect(response.status).toBe(200);
    expect(provider.sent.map((headers) => headers.get("authorization"))).toEqual(["signed"]);
  });

  it("the caller's abort ends the making of the headers at once: nothing is sent", async () => {
    const clock = new VirtualClock();
    const provider = providerOf([() => Response.json({ ok: true })]);
    const caller = new AbortController();
    const reason = new Error("the caller gave up");
    const call = clientOf(provider.send, clock)(URL, {
      ...perAttempt(() => new Promise<Headers>(() => undefined)),
      signal: caller.signal,
    });

    caller.abort(reason);

    await expect(advanceUntil(clock, call, seconds(1), 3)).rejects.toBe(reason);
    expect(provider.sent).toHaveLength(0);
  });
});

describe("#1618 review 3 (items 3, 4): a failure to make the headers", () => {
  it("ends the call with that error: not retried, and the breaker counts nothing", async () => {
    const clock = new VirtualClock();
    const provider = providerOf([() => Response.json({ ok: true })]);
    const breaker = breakerOf(clock);
    const client = clientOf(provider.send, clock, breaker);
    const failure = outage();
    let made = 0;

    const failed = client(
      URL,
      perAttempt(() => {
        made += 1;
        return Promise.reject(failure);
      }),
    );

    await expect(advanceUntil(clock, failed)).rejects.toBe(failure);
    expect(made).toBe(1);
    expect(provider.sent).toHaveLength(0);
    expect(await breaker.isOpen()).toBe(false);
    const next = await client(
      URL,
      perAttempt(() => Promise.resolve(new Headers())),
    );
    expect(next.status).toBe(200);
  });

  it("a half-open probe whose request could not be made is settled as a failure: the breaker opens again", async () => {
    const clock = new VirtualClock();
    let answerFirstProbe: (response: Response) => void = () => undefined;
    const firstProbeAnswer = new Promise<Response>((resolve) => {
      answerFirstProbe = resolve;
    });
    const provider = providerOf([
      () => new Response("down", { status: 503 }),
      // the first probe's answer comes only when the test gives it: that probe stays in flight
      () => new Response(new ReadableStream()),
    ]);
    const send = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> =>
      provider.sent.length === 1
        ? provider.send(input, init).then(() => firstProbeAnswer)
        : provider.send(input, init);
    const breaker = instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
      "per-attempt-provider",
      CircuitBreakerPolicy.fixed({
        failureThreshold: 1,
        failureWindow: minutes(10),
        openDuration: seconds(60),
        halfOpenProbes: 2,
      }),
    );
    const client = resilientFetch(
      {
        provider: "per-attempt-provider",
        timeout: minutes(5),
        maxStreamDuration: minutes(5),
        breaker,
        clock,
      },
      send,
    );
    const signed = () => perAttempt(() => Promise.resolve(new Headers()));
    expect((await client(URL, signed())).status).toBe(503);
    await clock.advance(seconds(61));
    const inFlight = client(URL, signed());
    await vi.waitFor(() => {
      expect(provider.sent).toHaveLength(2);
    });
    const failure = outage();

    await expect(
      client(
        URL,
        perAttempt(() => Promise.reject(failure)),
      ),
    ).rejects.toBe(failure);
    const third = client(URL, signed());

    await expect(third).rejects.toMatchObject({ code: "model.circuit-open" });
    expect(provider.sent).toHaveLength(2);
    expect(await breaker.isOpen()).toBe(true);
    answerFirstProbe(Response.json({ ok: true }));
    expect((await inFlight).status).toBe(200);
  });

  it("outside a probe a failure to make the headers leaves the breaker closed", async () => {
    const clock = new VirtualClock();
    const provider = providerOf([() => Response.json({ ok: true })]);
    const breaker = breakerOf(clock);
    const client = clientOf(provider.send, clock, breaker);

    await expect(
      client(
        URL,
        perAttempt(() => Promise.reject(outage())),
      ),
    ).rejects.toBeInstanceOf(ModelProviderFailureError);

    expect(await breaker.isOpen()).toBe(false);
    expect(
      (
        await client(
          URL,
          perAttempt(() => Promise.resolve(new Headers())),
        )
      ).status,
    ).toBe(200);
  });
});

describe("#1618 review 3 (item 1): the caller's bound on what of an answer is read", () => {
  const MOST = 1000;
  const bounded = (): RequestInit & { readonly [ANSWER_BYTES_AT_MOST]: number } => ({
    method: "POST",
    body: "{}",
    [ANSWER_BYTES_AT_MOST]: MOST,
  });

  it("an answer is read up to the bound and one byte more, the rest left unread", async () => {
    const { body, pulled } = countedBody(100_000, 100);
    const provider = providerOf([() => new Response(body, { status: 200 })]);

    const response = await clientOf(provider.send, new VirtualClock())(URL, bounded());

    expect((await response.arrayBuffer()).byteLength).toBe(MOST + 1);
    expect(pulled.bytes).toBeLessThanOrEqual(MOST + 300);
  });

  it("a refusal's body is read within the bound too", async () => {
    const { body, pulled } = countedBody(100_000, 100);
    const provider = providerOf([() => new Response(body, { status: 400 })]);

    const response = await clientOf(provider.send, new VirtualClock())(URL, bounded());

    expect(response.status).toBe(400);
    expect(pulled.bytes).toBeLessThanOrEqual(MOST + 300);
  });

  it("an answer within the bound is read whole, as it is", async () => {
    const provider = providerOf([() => new Response("x".repeat(MOST), { status: 200 })]);

    const response = await clientOf(provider.send, new VirtualClock())(URL, bounded());

    expect(await response.text()).toBe("x".repeat(MOST));
  });

  it("a request that sets no bound is read whole: no provider gets a limit it did not ask for", async () => {
    const { body, pulled } = countedBody(100_000, 100);
    const provider = providerOf([() => new Response(body, { status: 200 })]);

    const response = await clientOf(provider.send, new VirtualClock())(URL, {
      method: "POST",
      body: "{}",
    });

    expect((await response.arrayBuffer()).byteLength).toBe(100_000);
    expect(pulled.bytes).toBe(100_000);
  });
});

describe("#1618 review 4: a cancel, and a listener of a class", () => {
  it("a caller who leaves while a half-open probe is signed tells the breaker nothing, as during the send", async () => {
    const clock = new VirtualClock();
    const provider = providerOf([() => new Response("down", { status: 503 })]);
    const breaker = instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
      "per-attempt-provider",
      CircuitBreakerPolicy.fixed({
        failureThreshold: 1,
        failureWindow: minutes(10),
        openDuration: seconds(60),
      }),
    );
    const client = resilientFetch(
      {
        provider: "per-attempt-provider",
        timeout: seconds(5),
        maxStreamDuration: minutes(1),
        breaker,
        clock,
      },
      provider.send,
    );
    await client(
      URL,
      perAttempt(() => Promise.resolve(new Headers())),
    );
    await clock.advance(seconds(61));
    const caller = new AbortController();
    const reason = new Error("the caller left");

    const call = client(URL, {
      ...perAttempt(() => new Promise<Headers>(() => undefined)),
      signal: caller.signal,
    });
    caller.abort(reason);

    await expect(call).rejects.toBe(reason);
    expect(await breaker.isOpen()).toBe(false);
    expect(provider.sent).toHaveLength(1);
  });

  it("the breaker's listener is called on its store: a listener of a class reads its own fields", async () => {
    const clock = new VirtualClock();
    const calls = instanceCalls(clock, new InMemoryDatabase(), "instance-1");
    /** A store whose listener is a method: it reads its own field. */
    class RecordingStore {
      readonly rateLimits = calls.rateLimits;
      readonly clock = clock;
      readonly told: string[] = [];
      onTransition(transition: { readonly from: string; readonly to: string }): void {
        this.told.push(`${transition.from}→${transition.to}`);
      }
    }
    const store = new RecordingStore();
    const breaker = new CircuitBreaker(
      "listened-provider",
      CircuitBreakerPolicy.fixed({
        failureThreshold: 1,
        failureWindow: minutes(10),
        openDuration: seconds(60),
      }),
      store,
    );

    await breaker.recordFailure();

    expect(store.told).toEqual(["closed→open"]);
  });
});
