/**
 * Review 0.1.4 models-cloud, Azure's transport. M-1: a driver header that differs from the framework's auth header
 * only in case is replaced by it, never joined to it ("u, k" is no credential). M-2: a 401 the transport answers
 * with a fresh Entra token and one more send is not the provider's failure yet — a storm of them (a token revoked
 * early) never opens the breaker while the renewed token works; a 401 of the renewed token still counts.
 */
import { describe, expect, it } from "vitest";
import { EntraTokenSource } from "../../../src/cloud/azure-entra-auth.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { AzureTransport } from "../../../src/models/azure/azure-transport.js";
import { CircuitBreakerPolicy } from "../../../src/models/circuit-breaker-policy.js";
import { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { resilientFetch } from "../../../src/models/resilient-fetch.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { seconds } from "../../../src/units/index.js";
import { on, routed } from "../../cloud/cloud.fixture.js";
import { instanceCalls } from "../gateway.js";
import { apiError, fakeConnection } from "./azure.fixture.js";

describe("review 0.1.4 M-1: the driver's headers and the framework's auth", () => {
  it.each([
    [{ "Api-Key": "user-key" }, "api-key"],
    [{ "API-KEY": "user-key" }, "api-key"],
  ])(
    "%j with an api key: the request's api-key is the framework's alone",
    async (headers, name) => {
      const { connection, sent } = fakeConnection([Response.json({})]);
      const transport = new AzureTransport({ fetch: connection.fetch, apiKey: "k", headers });

      await transport.post("https://x.test", "{}");

      expect(sent[0]?.headers[name]).toBe("k");
    },
  );

  it("an Authorization header with an Entra token: the bearer is the framework's alone", async () => {
    const stub = routed(
      on("POST", "https://login.microsoftonline.com/", () =>
        Response.json({ access_token: "tok", expires_in: 3600 }),
      ),
    );
    const entra = new EntraTokenSource({
      entra: { clientId: "c", tenantId: "t", clientSecret: "s" },
      environment: {},
      fetch: stub.fetch,
      clock: new VirtualClock(),
    });
    const { connection, sent } = fakeConnection([Response.json({})]);
    const transport = new AzureTransport({
      fetch: connection.fetch,
      entra,
      headers: { Authorization: "Basic dXNlcg==", "X-Gateway": "apim" },
    });

    await transport.post("https://x.test", "{}");

    expect(sent[0]?.headers.authorization).toBe("Bearer tok");
    expect(sent[0]?.headers["x-gateway"]).toBe("apim");
  });
});

/** An Entra source whose every exchange gives a new token, and a service that refuses the tokens in `revoked`. */
function revokingService() {
  const clock = new VirtualClock();
  let minted = 0;
  const revoked = new Set<string>();
  const stub = routed(
    on("POST", "https://login.microsoftonline.com/", () => {
      minted += 1;
      return Response.json({ access_token: `tok${String(minted)}`, expires_in: 3600 });
    }),
  );
  const entra = new EntraTokenSource({
    entra: { clientId: "c", tenantId: "t", clientSecret: "s" },
    environment: {},
    fetch: stub.fetch,
    clock,
  });
  const service: typeof fetch = (_input, init) => {
    const bearer = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    return Promise.resolve(
      revoked.has(bearer) ? apiError(401, "401") : Response.json({ ok: true }),
    );
  };
  const breaker = instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
    "azure-test",
    CircuitBreakerPolicy.fixed({
      failureThreshold: 3,
      failureWindow: seconds(600),
      openDuration: seconds(600),
    }),
  );
  const fetch = resilientFetch(
    {
      provider: "azure-test",
      timeout: seconds(20),
      maxStreamDuration: seconds(60),
      breaker,
      clock,
    },
    service,
  );
  const transport = new AzureTransport({ fetch, entra });
  return { transport, revoke: (token: string) => revoked.add(token), minted: () => minted };
}

describe("review 0.1.4 M-2: an Entra 401 the transport renews", () => {
  it("five calls in flight when their token is revoked, each answered once renewed: the breaker stays closed", async () => {
    const service = revokingService();
    // the token in hand, then revoked under every call in flight
    await service.transport.post("https://x.test", "{}");
    service.revoke("tok1");

    const answers = await Promise.all(
      Array.from({ length: 5 }, () => service.transport.post("https://x.test", "{}")),
    );

    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200]);
    // a sixth call is let through: no circuit-open
    const sixth = await service.transport.post("https://x.test", "{}");
    expect(sixth.status).toBe(200);
    // one exchange for every call in flight
    expect(service.minted()).toBe(2);
  });

  it("a renewed token refused too is the provider's failure: three such calls open the breaker", async () => {
    const service = revokingService();
    for (let token = 1; token <= 7; token += 1) service.revoke(`tok${String(token)}`);

    for (let call = 0; call < 3; call += 1)
      await expect(service.transport.post("https://x.test", "{}")).rejects.toMatchObject({
        status: 401,
      });

    await expect(service.transport.post("https://x.test", "{}")).rejects.toBeInstanceOf(
      ModelCallError,
    );
  });
});

describe("review 0.1.4 M-2: an api key is renewed by nobody", () => {
  it("a 401 of an api key counts at once: two open the breaker", async () => {
    const clock = new VirtualClock();
    const breaker = instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
      "azure-test",
      CircuitBreakerPolicy.fixed({
        failureThreshold: 2,
        failureWindow: seconds(600),
        openDuration: seconds(600),
      }),
    );
    const service: typeof fetch = () => Promise.resolve(apiError(401, "401"));
    const fetch = resilientFetch(
      {
        provider: "azure-test",
        timeout: seconds(20),
        maxStreamDuration: seconds(60),
        breaker,
        clock,
      },
      service,
    );
    const transport = new AzureTransport({ fetch, apiKey: "k" });

    for (let call = 0; call < 2; call += 1)
      await expect(transport.post("https://x.test", "{}")).rejects.toMatchObject({ status: 401 });

    await expect(transport.post("https://x.test", "{}")).rejects.toBeInstanceOf(ModelCallError);
  });
});
