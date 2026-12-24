/**
 * Review 0.1.4 models-cloud M-2: a request that names the status its caller renews its credential on
 * (`RENEWED_ON_STATUS`, Azure's Entra 401) tells the breaker nothing of an answer of that status — neither a failure
 * nor a success: the caller answers it with a fresh credential, and that request's own answer is what counts. Any
 * other status, and the same status on a request that names none, is counted as before.
 */
import { describe, expect, it } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { CircuitBreakerPolicy } from "../../src/models/circuit-breaker-policy.js";
import { ModelCallError } from "../../src/models/circuit-breaker.js";
import { RENEWED_ON_STATUS, resilientFetch } from "../../src/models/resilient-fetch.js";
import { renewedOnStatusOf } from "../../src/models/calls/per-attempt.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { instanceCalls } from "./gateway.js";

const URL = "https://provider.test/v1/call";

/** A provider's fetch over a breaker that opens at the second failure, answering `status` to every request. */
function providerAnswering(status: number) {
  const clock = new VirtualClock();
  const breaker = instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
    "renewing-test",
    CircuitBreakerPolicy.fixed({
      failureThreshold: 2,
      failureWindow: seconds(600),
      openDuration: seconds(600),
    }),
  );
  const send = (): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify({ error: { code: "x" } }), { status }));
  return resilientFetch(
    {
      provider: "renewing-test",
      timeout: seconds(20),
      maxStreamDuration: seconds(60),
      breaker,
      clock,
    },
    send,
  );
}

describe("review 0.1.4 M-2: the status its caller renews its credential on", () => {
  it("a 401 the request names is answered and never counted: the breaker stays closed however many come", async () => {
    const fetch = providerAnswering(401);

    for (let call = 0; call < 4; call += 1) {
      const answer = await fetch(URL, { method: "POST", [RENEWED_ON_STATUS]: 401 } as RequestInit);
      expect(answer.status).toBe(401);
    }
  });

  it("a 401 on a request that names none counts: the second opens the breaker", async () => {
    const fetch = providerAnswering(401);

    await fetch(URL, { method: "POST" });
    await fetch(URL, { method: "POST" });

    await expect(fetch(URL, { method: "POST" })).rejects.toBeInstanceOf(ModelCallError);
  });

  it("another provider refusal than the one named still counts (a 402 under a renewed 401)", async () => {
    const fetch = providerAnswering(402);
    const init = { method: "POST", [RENEWED_ON_STATUS]: 401 } as RequestInit;

    await fetch(URL, init);
    await fetch(URL, init);

    await expect(fetch(URL, init)).rejects.toBeInstanceOf(ModelCallError);
  });

  it("reads the status a request names, and none from one that names none", () => {
    expect(renewedOnStatusOf({ [RENEWED_ON_STATUS]: 401 } as RequestInit)).toBe(401);
    expect(renewedOnStatusOf({ method: "POST" })).toBeUndefined();
    expect(renewedOnStatusOf(undefined)).toBeUndefined();
  });
});
