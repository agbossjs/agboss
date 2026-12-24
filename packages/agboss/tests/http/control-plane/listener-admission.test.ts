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
import { JwksUnavailableError } from "../../../src/http/control-plane/jwks-cache.js";
import { minutes, seconds } from "../../../src/units/index.js";
import {
  bearerAuthenticator,
  fakeApp,
  get,
  serve,
  TOKENS,
  type Served,
} from "./listener-fixture.js";

let served: Served | undefined;
/** The server of the test, for a call made in a closure. */
const running = (): Served => {
  if (served === undefined) throw new Error("no server is running");
  return served;
};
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

  it("lets a caller with a good credential from the same address through, refunds it, and still holds a new credential to the address's ceiling", async () => {
    const tries = { count: 0 };
    served = await strangers(fakeApp(), tries, { burst: 1, perSecond: 0.001 });
    for (let guess = 0; guess < 5; guess += 1)
      expect((await get(served, GET, `guess-${String(guess)}`)).status).toBe(401);
    // a good credential's own bucket holds one, and a success gives it back: it can come again and again
    for (let call = 0; call < 8; call += 1)
      expect((await get(served, GET, "good-1")).status).toBe(200);
    for (let guess = 5; guess < 10; guess += 1) await get(served, GET, `guess-${String(guess)}`);
    expect((await get(served, GET, "good-1")).status).toBe(200);
    expect((await get(served, GET, "good-2")).status).toBe(429);
  });

  it("takes the tokens before the authenticator is asked: parallel tries cannot overshoot", async () => {
    const tries = { count: 0 };
    served = await strangers(fakeApp(), tries, { burst: 3, perSecond: 0.001 });
    const answers = await Promise.all(Array.from({ length: 12 }, () => get(running(), GET, "bad")));
    const statuses = answers.map((answer) => answer.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(3);
    expect(statuses.filter((status) => status === 429)).toHaveLength(9);
    expect(tries.count).toBe(3);
    const guesses = await Promise.all(
      Array.from({ length: 40 }, (_, index) => get(running(), GET, `g${String(index)}`)),
    );
    expect(guesses.filter((answer) => answer.status === 401)).toHaveLength(27);
  });

  it("counts the addresses the host names, not the socket's", async () => {
    const clientAddress = (req: IncomingMessage) => String(req.headers["x-client"]);
    const tries = { count: 0 };
    served = await strangers(fakeApp(), tries, { burst: 1, perSecond: 0.001 }, { clientAddress });
    const from = (who: string) => get(running(), GET, "bad", { "x-client": who });
    expect([(await from("a")).status, (await from("a")).status, (await from("b")).status]).toEqual([
      401, 429, 401,
    ]);
  });

  it("never counts a pair the authenticator accepted lately: a known caller is not locked out by strangers on its address", async () => {
    const fake = fakeApp();
    const tries = { count: 0 };
    served = await strangers(fake, tries, { burst: 1, perSecond: 0.001 });
    expect((await get(served, GET, "good-1")).status).toBe(200);
    for (let guess = 0; guess < 12; guess += 1) await get(served, GET, `guess-${String(guess)}`);
    // the address's ceiling (10) is spent: a stranger is told 429, the known caller goes on without a token
    expect((await get(served, GET, "guess-x")).status).toBe(429);
    for (let call = 0; call < 5; call += 1)
      expect((await get(served, GET, "good-1")).status).toBe(200);
    // a new credential of the same address is not known: it waits with the strangers
    expect((await get(served, GET, "good-2")).status).toBe(429);
    // five minutes on, the pair is no longer known
    await fake.clock.advance(minutes(5));
    expect((await get(served, GET, "good-1")).status).toBe(200);
  });

  it("forgets a pair the authenticator refuses once, and does not let another address use it", async () => {
    const fake = fakeApp();
    let revoked = false;
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: (request) =>
        revoked
          ? ControlPlaneAuthResult.unauthenticated("no")
          : ControlPlaneAuthResult.authenticated({
              actor: { id: "a" },
              roles: new Set(["viewer"]),
              allowedTenants: "all",
              rateLimitKey: String(request.http.headers["x-client"]),
            }),
    };
    const clientAddress = (req: IncomingMessage) => String(req.headers["x-client"]);
    served = await serve(fake, {
      authenticator,
      rateLimit: { burst: 1, perSecond: 0.001 },
      clientAddress,
    });
    expect((await get(served, GET, "t", { "x-client": "a" })).status).toBe(200);
    revoked = true;
    expect((await get(served, GET, "t", { "x-client": "a" })).status).toBe(401);
    // the refusal charged the credential's bucket (one token): the pair is a stranger's now, and spent
    expect((await get(served, GET, "t", { "x-client": "a" })).status).toBe(429);
    revoked = false;
    // another address with the same credential is no known pair: its own bucket
    expect((await get(served, GET, "t", { "x-client": "b" })).status).toBe(200);
  });

  it("caps a parallel batch on a known pair after its credential is revoked, and the first refusal evicts the pair", async () => {
    const fake = fakeApp();
    let asked = 0;
    let revoked = false;
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: () => {
        asked += 1;
        return revoked
          ? ControlPlaneAuthResult.unauthenticated("no")
          : ControlPlaneAuthResult.authenticated({
              actor: { id: "a" },
              roles: new Set(["viewer"]),
              allowedTenants: "all",
              rateLimitKey: `k${String(asked)}`,
            });
      },
    };
    served = await serve(fake, { authenticator, rateLimit: { burst: 1, perSecond: 0.001 } });
    expect((await get(served, GET, "t")).status).toBe(200);
    asked = 0;
    revoked = true;
    const answers = await Promise.all(Array.from({ length: 40 }, () => get(running(), GET, "t")));
    const statuses = answers.map((answer) => answer.status);
    // the pair's own bucket holds ten (ten times the burst); the rest are 429 whatever the authenticator would say
    expect(asked).toBeLessThanOrEqual(11);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThanOrEqual(29);
    expect(statuses.every((status) => status === 401 || status === 429)).toBe(true);
    // evicted: no longer known, and its credential bucket was charged by each refusal
    asked = 0;
    expect((await get(served, GET, "t")).status).toBe(429);
    expect(asked).toBe(0);
  });

  it("evicts a known pair at its first refusal and charges the strangers' buckets for it", async () => {
    let revoked = false;
    let asked = 0;
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: () => {
        asked += 1;
        return revoked
          ? ControlPlaneAuthResult.unauthenticated("no")
          : ControlPlaneAuthResult.authenticated({
              actor: { id: "a" },
              roles: new Set(["viewer"]),
              allowedTenants: "all",
            });
      },
    };
    served = await serve(fakeApp(), { authenticator, rateLimit: { burst: 2, perSecond: 0.001 } });
    expect((await get(served, GET, "t")).status).toBe(200);
    revoked = true;
    expect((await get(served, GET, "t")).status).toBe(401);
    // the pair is forgotten: it is a stranger's now, with one token of two left
    expect((await get(served, GET, "t")).status).toBe(401);
    expect((await get(served, GET, "t")).status).toBe(429);
    expect(asked).toBe(3);
  });

  it("warns at the start about a custom authenticator with a rate limit and no credentialKey, and about nothing else", () => {
    const warned = (options: object) => {
      const fake = fakeApp();
      controlPlaneHttpListener(fake.app, {
        rateLimit: { burst: 1, perSecond: 1 },
        clientAddress: () => "a",
        authenticator: bearerAuthenticator(),
        ...options,
      });
      return fake.lines.filter((line) => line.code === "control.rate-limit-credential-key").length;
    };
    const custom: ControlPlaneAuthenticatorHandler = {
      authenticate: () => ControlPlaneAuthResult.unauthenticated("no"),
    };
    expect(warned({ authenticator: custom })).toBe(1);
    expect(warned({ authenticator: custom, credentialKey: () => "k" })).toBe(0);
    expect(warned({})).toBe(0);
    expect(warned({ authenticator: custom, rateLimit: undefined })).toBe(0);
  });

  it("reads the credential where the host says: a request with none is counted by its address only", async () => {
    const tries = { count: 0 };
    const credentialKey = (req: IncomingMessage) => req.headers["x-api-key"] as string | undefined;
    served = await strangers(fakeApp(), tries, { burst: 1, perSecond: 0.001 }, { credentialKey });
    const withKey = (key: string) => get(running(), GET, undefined, { "x-api-key": key });
    expect([
      (await withKey("k")).status,
      (await withKey("k")).status,
      (await withKey("k2")).status,
    ]).toEqual([401, 429, 401]);
    // no key: no credential bucket, the address's ceiling (10) alone: 2 spent, 8 more
    const statuses: number[] = [];
    for (let call = 0; call < 10; call += 1)
      statuses.push((await get(served, GET, undefined)).status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(8);
    expect(statuses.slice(8)).toEqual([429, 429]);
  });

  it("warns at the start when a rate limit counts the socket's address, and not when the host names it", () => {
    const warned = (options: object) => {
      const fake = fakeApp();
      controlPlaneHttpListener(fake.app, { authenticator: bearerAuthenticator(), ...options });
      return fake.lines.filter((line) => line.code === "control.rate-limit-shared-address").length;
    };
    expect(warned({ rateLimit: { burst: 1, perSecond: 1 } })).toBe(1);
    expect(warned({ rateLimit: { burst: 1, perSecond: 1 }, clientAddress: () => "a" })).toBe(0);
    expect(warned({})).toBe(0);
  });

  it("gives a try back when the authenticator could not judge it: an outage of the issuer does not lock a caller out", async () => {
    let isDown = true;
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: () => {
        if (isDown) throw new JwksUnavailableError();
        return ControlPlaneAuthResult.authenticated({
          actor: { id: "a" },
          roles: new Set(["viewer"]),
          allowedTenants: "all",
        });
      },
    };
    served = await serve(fakeApp(), { authenticator, rateLimit: { burst: 1, perSecond: 0.001 } });
    for (let call = 0; call < 12; call += 1) expect((await get(served, GET, "t")).status).toBe(500);
    isDown = false;
    expect((await get(served, GET, "t")).status).toBe(200);
  });

  it("holds strangers to the address's ceiling when the authenticator throws for a bad credential, and locks no credential out for it", async () => {
    let asked = 0;
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: (request) => {
        asked += 1;
        if (!String(request.http.headers.authorization).includes("good"))
          throw new Error("jwt malformed");
        return ControlPlaneAuthResult.authenticated({
          actor: { id: "a" },
          roles: new Set(["viewer"]),
          allowedTenants: "all",
        });
      },
    };
    served = await serve(fakeApp(), { authenticator, rateLimit: { burst: 1, perSecond: 0.001 } });
    const statuses: number[] = [];
    for (let guess = 0; guess < 30; guess += 1)
      statuses.push((await get(served, GET, guess < 5 ? "bad" : `g-${String(guess)}`)).status);
    // one credential's own bucket (one) is given back: five tries of it are asked, as an outage would need
    expect(statuses).toEqual([
      ...Array.from({ length: 10 }, () => 500),
      ...Array.from({ length: 20 }, () => 429),
    ]);
    expect(asked).toBe(10);
  });

  it("caps the tries of a known pair whose credential began to make the authenticator throw", async () => {
    let isDown = false;
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: () => {
        if (isDown) throw new Error("jwt expired");
        return ControlPlaneAuthResult.authenticated({
          actor: { id: "a" },
          roles: new Set(["viewer"]),
          allowedTenants: "all",
        });
      },
    };
    served = await serve(fakeApp(), { authenticator, rateLimit: { burst: 1, perSecond: 0.001 } });
    expect((await get(served, GET, "t")).status).toBe(200);
    isDown = true;
    const statuses: number[] = [];
    for (let call = 0; call < 15; call += 1) statuses.push((await get(served, GET, "t")).status);
    expect(statuses.filter((status) => status === 500)).toHaveLength(10);
    expect(statuses.slice(10).every((status) => status === 429)).toBe(true);
  });

  it("counts a request that names no credential, and a refusal of a known caller", async () => {
    const forbidden: ControlPlaneAuthenticatorHandler = {
      authenticate: () => ControlPlaneAuthResult.forbidden("no"),
    };
    served = await serve(fakeApp(), {
      authenticator: forbidden,
      rateLimit: { burst: 1, perSecond: 0.001 },
    });
    // no credential: the address's ceiling (ten times the burst) alone counts
    for (let call = 0; call < 10; call += 1)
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

  it("reads both as percent-encoded text: an id outside Latin-1 can be expected, and one it cannot read is a mismatch", async () => {
    const authenticator: ControlPlaneAuthenticatorHandler = {
      authenticate: () =>
        ControlPlaneAuthResult.authenticated({
          actor: { id: "Иван 100%", orgId: "отдел" },
          roles: new Set(["viewer"]),
          allowedTenants: "all",
        }),
    };
    served = await serve(fakeApp(), { authenticator });
    const as = async (actor: string, org: string) =>
      (
        await get(running(), GET, "t", {
          "x-agboss-expected-actor": actor,
          "x-agboss-expected-org": org,
        })
      ).status;
    const [id, org] = ["Иван 100%", "отдел"].map((text) => encodeURIComponent(text));
    expect(await as(id ?? "", org ?? "")).toBe(200);
    expect(await as(encodeURIComponent("Пётр"), org ?? "")).toBe(403);
    expect(await as("%E0%A4%A", org ?? "")).toBe(403);
  });
});
