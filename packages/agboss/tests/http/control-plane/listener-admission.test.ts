/**
 * #1626 (AC1): the admission of a request — an authenticator that fails or answers what the builders did not make is
 * `500` and never its text, a custom `@ControlPlaneAuthenticator` is the application's own, a rate limit is per caller
 * on the clock.
 */
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import {
  ControlPlaneAuthResult,
  type ControlPlaneAuthenticatorHandler,
} from "../../../src/http/control-plane/auth-result.js";
import { ControlPlaneAuthenticator } from "../../../src/http/control-plane/authenticator.decorator.js";
import { controlPlaneHttpListener } from "../../../src/http/control-plane/listener.js";
import { seconds } from "../../../src/units/index.js";
import {
  bearerAuthenticator,
  fakeApp,
  get,
  serve,
  TOKENS,
  type Served,
} from "./listener-fixture.js";

let served: Served | undefined;
afterEach(async () => {
  await served?.stop();
  served = undefined;
});

const GET = "/control/v1/health";

describe("#1626: an authenticator that is not trusted", () => {
  it("is 500 with no text when it throws or answers what the builders did not make, and the host is told", async () => {
    const told: unknown[] = [];
    for (const authenticate of [
      () => {
        throw new Error("jwks.internal:8443 refused");
      },
      () => Promise.reject(new Error("db password")),
      () => ({
        kind: "authenticated",
        principal: { actor: { id: "a" }, roles: new Set(["admin"]), allowedTenants: "all" },
      }),
      () => undefined,
    ]) {
      const fake = fakeApp();
      served = await serve(fake, {
        authenticator: { authenticate } as never,
        onError: (error) => told.push(error),
      });
      const answer = await get(served, GET, "any");
      expect(answer).toMatchObject({
        status: 500,
        body: {
          error: {
            code: "control.authentication-failed",
            message: "the caller could not be resolved",
          },
        },
      });
      expect(JSON.stringify(answer.body)).not.toMatch(/jwks|password/u);
      expect(fake.calls).toEqual([]);
      await served.stop();
    }
    expect(told).toHaveLength(2);
    served = undefined;
  });

  it("is a 403 with the host's reason when it knows the caller and refuses it", async () => {
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: () => ControlPlaneAuthResult.forbidden("revoked"),
    };
    served = await serve(fakeApp(), { authenticator });
    expect(await get(served, GET, "x")).toMatchObject({
      status: 403,
      body: { error: { code: "control.forbidden", message: "revoked" } },
    });
  });

  it("is a 401 without a challenge when it names none", async () => {
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: () => ControlPlaneAuthResult.unauthenticated("who?"),
    };
    served = await serve(fakeApp(), { authenticator });
    const answer = await get(served, GET, "x");
    expect(answer.status).toBe(401);
    expect(answer.headers.has("www-authenticate")).toBe(false);
  });

  it("is asked for the request and what it asks for", async () => {
    const seen: (string | undefined)[] = [];
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: (request) => {
        seen.push(request.operation);
        return ControlPlaneAuthResult.unauthenticated("no");
      },
    };
    served = await serve(fakeApp(), { authenticator });
    await get(served, "/control/v1/executions/e1/audit?tenantId=a", "x");
    expect(seen).toEqual(["GET /executions/e1/audit"]);
  });
});

describe("#1626: @ControlPlaneAuthenticator", () => {
  @ControlPlaneAuthenticator()
  class OpsAuthenticator implements ControlPlaneAuthenticatorHandler {
    authenticate(): ReturnType<ControlPlaneAuthenticatorHandler["authenticate"]> {
      return ControlPlaneAuthResult.authenticated({
        actor: { id: "custom-carl" },
        roles: new Set(["viewer"]),
        allowedTenants: new Set(["acme"]),
        rateLimitKey: "carl-key",
      });
    }
  }

  it("is taken from the application's container and its principal is the caller", async () => {
    const fake = fakeApp();
    const resolve = fake.app.resolve.bind(fake.app);
    Object.assign(fake.app, {
      resolve: (token: unknown) =>
        token === OpsAuthenticator ? new OpsAuthenticator() : resolve(token as never),
    });
    served = await serve(fake, { authenticator: OpsAuthenticator });
    expect((await get(served, "/control/v1/pauses?tenantId=acme", "any")).status).toBe(200);
    expect((await get(served, "/control/v1/pauses?tenantId=other", "any")).status).toBe(403);
  });

  it("is refused for a class that is not decorated", () => {
    class Plain {
      authenticate(): never {
        throw new Error("never");
      }
    }
    const made = () => controlPlaneHttpListener(fakeApp().app, { authenticator: Plain });
    expect(made).toThrow(ConfigError.Component);
    expect(made).toThrow(
      "[control.not-an-authenticator] Plain is not a @ControlPlaneAuthenticator",
    );
  });
});

describe("#1626: the rate limit", () => {
  it("is none by default", async () => {
    served = await serve(fakeApp());
    for (let index = 0; index < 20; index += 1)
      expect((await get(served, GET, TOKENS.viewer)).status).toBe(200);
  });

  it("takes a token per request from the caller's bucket, tells when the next one comes, and gives them back on the clock", async () => {
    const fake = fakeApp();
    served = await serve(fake, { rateLimit: { burst: 2, perSecond: 0.5 } });
    expect((await get(served, GET, TOKENS.viewer)).status).toBe(200);
    expect((await get(served, GET, TOKENS.viewer)).status).toBe(200);
    const limited = await get(served, GET, TOKENS.viewer);
    expect(limited).toMatchObject({
      status: 429,
      body: { error: { code: "control.rate-limited" } },
    });
    expect(limited.headers.get("retry-after")).toBe("2");
    // another caller has a bucket of its own
    expect((await get(served, GET, TOKENS.operator)).status).toBe(200);
    await fake.clock.advance(seconds(1));
    expect((await get(served, GET, TOKENS.viewer)).status).toBe(429);
    await fake.clock.advance(seconds(1));
    expect((await get(served, GET, TOKENS.viewer)).status).toBe(200);
    // a long wait refills no more than the burst
    await fake.clock.advance(seconds(3600));
    const statuses = [];
    for (let index = 0; index < 3; index += 1)
      statuses.push((await get(served, GET, TOKENS.viewer)).status);
    expect(statuses).toEqual([200, 200, 429]);
  });

  it("is keyed by the principal's rateLimitKey when it has one", async () => {
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: (request) =>
        ControlPlaneAuthResult.authenticated({
          actor: { id: String(request.http.headers["x-who"]) },
          roles: new Set(["viewer"]),
          allowedTenants: "all",
          rateLimitKey: "shared",
        }),
    };
    served = await serve(fakeApp(), { authenticator, rateLimit: { burst: 1, perSecond: 1 } });
    expect((await get(served, GET, "t", { "x-who": "a" })).status).toBe(200);
    expect((await get(served, GET, "t", { "x-who": "b" })).status).toBe(429);
  });
});

describe("#1626: the limits of the rate limit", () => {
  it("is refused for a burst that is no whole number of 1 or more, or a refill that is not above 0", () => {
    for (const rateLimit of [
      { burst: 0, perSecond: 1 },
      { burst: 1.5, perSecond: 1 },
      { burst: Number.NaN, perSecond: 1 },
      { burst: 1, perSecond: 0 },
      { burst: 1, perSecond: -1 },
      { burst: 1, perSecond: Number.POSITIVE_INFINITY },
      { burst: 1, perSecond: Number.NaN },
    ])
      expect(() =>
        controlPlaneHttpListener(fakeApp().app, {
          authenticator: bearerAuthenticator(),
          rateLimit,
        }),
      ).toThrow("[control.rate-limit-invalid]");
    expect(() =>
      controlPlaneHttpListener(fakeApp().app, {
        authenticator: bearerAuthenticator(),
        rateLimit: { burst: 1, perSecond: 0.001 },
      }),
    ).not.toThrow();
  });

  const strangers = (
    fake: ReturnType<typeof fakeApp>,
    tries: { count: number },
    rateLimit: { burst: number; perSecond: number },
    extra: object = {},
  ) => {
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: (request) => {
        tries.count += 1;
        return String(request.http.headers.authorization).includes("good")
          ? ControlPlaneAuthResult.authenticated({
              actor: { id: "good-gail" },
              roles: new Set(["viewer"]),
              allowedTenants: "all",
              rateLimitKey: `k${String(tries.count)}`,
            })
          : ControlPlaneAuthResult.unauthenticated("no");
      },
    };
    return serve(fake, { authenticator, rateLimit, ...extra });
  };

  it("stops a credential after its burst without asking the authenticator, and tells when it may try again", async () => {
    const fake = fakeApp();
    const tries = { count: 0 };
    served = await strangers(fake, tries, { burst: 2, perSecond: 1 });
    expect([
      (await get(served, GET, "bad")).status,
      (await get(served, GET, "bad")).status,
    ]).toEqual([401, 401]);
    const limited = await get(served, GET, "bad");
    expect([limited.status, limited.body.error?.code, limited.headers.get("retry-after")]).toEqual([
      429,
      "control.rate-limited",
      "1",
    ]);
    expect(tries.count).toBe(2);
    await fake.clock.advance(seconds(1));
    expect((await get(served, GET, "bad")).status).toBe(401);
  });

  it("stops guesses with varying credentials at the address's ceiling, ten times a credential's burst", async () => {
    const tries = { count: 0 };
    served = await strangers(fakeApp(), tries, { burst: 2, perSecond: 0.001 });
    const statuses: number[] = [];
    for (let guess = 0; guess < 25; guess += 1)
      statuses.push((await get(served, GET, `guess-${String(guess)}`)).status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(20);
    expect(statuses.slice(20)).toEqual([429, 429, 429, 429, 429]);
    expect(tries.count).toBe(20);
  });

  it("lets a caller with a good credential from the same address through, until the address's ceiling, and refunds it", async () => {
    const tries = { count: 0 };
    served = await strangers(fakeApp(), tries, { burst: 1, perSecond: 0.001 });
    for (let guess = 0; guess < 5; guess += 1)
      expect((await get(served, GET, `guess-${String(guess)}`)).status).toBe(401);
    // a good credential's own bucket holds one, and a success gives it back: it can come again and again
    for (let call = 0; call < 8; call += 1)
      expect((await get(served, GET, "good-1")).status).toBe(200);
    for (let guess = 5; guess < 10; guess += 1) await get(served, GET, `guess-${String(guess)}`);
    expect((await get(served, GET, "good-1")).status).toBe(429);
  });

  it("takes the tokens before the authenticator is asked: parallel tries cannot overshoot", async () => {
    const tries = { count: 0 };
    served = await strangers(fakeApp(), tries, { burst: 3, perSecond: 0.001 });
    const answers = await Promise.all(
      Array.from({ length: 12 }, () => get(served as Served, GET, "bad")),
    );
    const statuses = answers.map((answer) => answer.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(3);
    expect(statuses.filter((status) => status === 429)).toHaveLength(9);
    expect(tries.count).toBe(3);
    const guesses = await Promise.all(
      Array.from({ length: 40 }, (_, index) => get(served as Served, GET, `g${String(index)}`)),
    );
    expect(guesses.filter((answer) => answer.status === 401)).toHaveLength(27);
  });

  it("counts the addresses the host names, not the socket's", async () => {
    const clientAddress = (req: IncomingMessage) => String(req.headers["x-client"]);
    const tries = { count: 0 };
    served = await strangers(fakeApp(), tries, { burst: 1, perSecond: 0.001 }, { clientAddress });
    const from = (who: string) => get(served as Served, GET, "bad", { "x-client": who });
    expect([(await from("a")).status, (await from("a")).status, (await from("b")).status]).toEqual([
      401, 429, 401,
    ]);
  });

  it("counts a request that names no credential, and a refusal of a known caller", async () => {
    const forbidden: ControlPlaneAuthenticatorHandler = {
      authenticate: () => ControlPlaneAuthResult.forbidden("no"),
    };
    served = await serve(fakeApp(), {
      authenticator: forbidden,
      rateLimit: { burst: 1, perSecond: 0.001 },
    });
    expect((await get(served, GET, undefined)).status).toBe(403);
    expect((await get(served, GET, undefined)).status).toBe(429);
  });
});

describe("#1626: the actor and organisation the client expects", () => {
  it("compares the organisation too, when it is sent", async () => {
    served = await serve(fakeApp());
    const ok = await get(served, GET, TOKENS.admin, {
      "x-agboss-expected-actor": "sre-alice",
      "x-agboss-expected-org": "ops",
    });
    const wrongOrg = await get(served, GET, TOKENS.admin, {
      "x-agboss-expected-actor": "sre-alice",
      "x-agboss-expected-org": "other",
    });
    const noOrg = await get(served, GET, TOKENS.operator, { "x-agboss-expected-org": "ops" });
    expect([ok.status, wrongOrg.status, noOrg.status]).toEqual([200, 403, 403]);
    expect(wrongOrg.body.error?.code).toBe("control.actor-mismatch");
  });
});
