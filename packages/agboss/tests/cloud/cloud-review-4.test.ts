/**
 * #1618 fourth review: a credential request ends at its timeout on the clock even when the transport does not heed
 * the signal it is given, and when its body stalls after the headers.
 */
import { describe, expect, it } from "vitest";
import { credentialFetchOf } from "../../src/cloud/credential-fetch.js";
import { ModelFailure } from "../../src/models/index.js";
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";

/** What a call settled with, once it has. */
async function settledOf(call: Promise<unknown>, clock: VirtualClock): Promise<unknown> {
  const outcome: { settled: boolean; value?: unknown } = { settled: false };
  call.then(
    (value: unknown) => Object.assign(outcome, { settled: true, value }),
    (error: unknown) => Object.assign(outcome, { settled: true, value: error }),
  );
  await clock.advance(seconds(1));
  return outcome;
}

describe("#1618 review 4: a credential request is bounded by its timeout alone", () => {
  it("a transport that never answers and ignores its signal ends at the timeout, as an outage", async () => {
    const clock = new VirtualClock();
    const fetchOf = credentialFetchOf(
      () => new Promise<Response>(() => undefined),
      clock,
      seconds(1),
      "the container credential service",
    );

    const outcome = await settledOf(fetchOf("http://127.0.0.1:2703/v1/credentials"), clock);

    expect(outcome).toMatchObject({ settled: true });
    const error = (outcome as { value: unknown }).value;
    expect(error).toBeInstanceOf(ModelProviderFailureError);
    expect(error).toMatchObject({ failure: ModelFailure.Timeout });
    expect((error as Error).cause).toMatchObject({
      message: "the container credential service did not answer within 1000 ms",
    });
  });

  it("an answer whose body stalls after its headers ends at the timeout too", async () => {
    const clock = new VirtualClock();
    const stalled = () =>
      Promise.resolve(
        new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined) })),
      );
    const fetchOf = credentialFetchOf(stalled, clock, seconds(1), "IMDS");

    const outcome = await settledOf(fetchOf("http://169.254.169.254/latest/api/token"), clock);

    expect(outcome).toMatchObject({ settled: true });
    expect((outcome as { value: unknown }).value).toMatchObject({ failure: ModelFailure.Timeout });
  });
});
