/**
 * Focused unit tests for control-plane admission, audit, authenticator decorator,
 * known-callers, rate-limit, tries, and oidc-claims helpers.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { AnyTenantApp } from "../../../src/app/types.js";
import { recordedOptionsOf } from "../../../src/components/option-keys.js";
import { secret } from "../../../src/environments/secret.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import {
  admitted,
  EXPECTED_ACTOR_HEADER,
  notifyHost,
  type Admission,
} from "../../../src/http/control-plane/admission.js";
import { admissionOf } from "../../../src/http/control-plane/admission-start.js";
import { ChangeAudit, pseudonymizer } from "../../../src/http/control-plane/audit.js";
import {
  ControlPlaneAuthenticator,
  controlPlaneAuthenticatorOf,
} from "../../../src/http/control-plane/authenticator.decorator.js";
import {
  ControlPlaneAuthKind,
  ControlPlaneAuthResult,
} from "../../../src/http/control-plane/auth-result.js";
import type { ControlPlaneHttpOptions } from "../../../src/http/control-plane/options.js";
import type { LogCall } from "../../../src/logging/log-pipeline.js";
import { KnownCallers } from "../../../src/http/control-plane/known-callers.js";
import { principalOf, type ClaimsPolicy } from "../../../src/http/control-plane/oidc-claims.js";
import { TokenBuckets } from "../../../src/http/control-plane/rate-limit.js";
import type { Change, ChangeRoute } from "../../../src/http/control-plane/route-types.js";
import { reserved } from "../../../src/http/control-plane/tries.js";
import type { FrameworkLog } from "../../../src/infrastructure/logger.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { minutes, ms, seconds } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";

const makeReq = (
  headers: Record<string, string | undefined> = {},
  remoteAddress?: string,
): IncomingMessage =>
  asFixture<IncomingMessage>({
    headers,
    socket: { remoteAddress },
  });

const makeRes = () => {
  const chunks: Buffer[] = [];
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    writeHead: vi.fn((status: number, headers: Record<string, string>) => {
      res.statusCode = status;
      res.headers = headers;
      return res;
    }),
    end: vi.fn((text: string) => {
      chunks.push(Buffer.from(text));
    }),
  };
  return {
    res: asFixture<ServerResponse>(res),
    getBody: () => JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
    getStatus: () => res.statusCode,
    getHeaders: () => res.headers,
  };
};

describe("control-plane admission-start", () => {
  const makeLog = () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() });

  it("refuses null authenticator, returns empty limits without rateLimit, warns on defaults, and handles missing remoteAddress", () => {
    const clock = new VirtualClock();
    const log = makeLog();
    const app = asFixture<AnyTenantApp>({});
    const authenticator = {
      authenticate: () => Promise.resolve(ControlPlaneAuthResult.unauthenticated("no")),
    };

    expect(() =>
      admissionOf(
        app,
        asFixture<ControlPlaneHttpOptions>({ authenticator: null }),
        clock,
        asFixture<FrameworkLog>(log),
      ),
    ).toThrowError(ConfigError.Option);

    const unlimited = admissionOf(app, { authenticator }, clock, asFixture<FrameworkLog>(log));
    expect(unlimited.buckets).toBeUndefined();
    expect(unlimited.tries).toBeUndefined();
    expect(unlimited.known).toBeUndefined();
    expect(unlimited.clientAddress(makeReq({}, "1.2.3.4"))).toBe("1.2.3.4");
    expect(unlimited.clientAddress(makeReq({}, undefined))).toBe("");

    admissionOf(
      app,
      { authenticator, rateLimit: { burst: 1, perSecond: 1 } },
      clock,
      asFixture<FrameworkLog>(log),
    );
    expect(log.warn).toHaveBeenCalledWith(
      "control.rate-limit-shared-address",
      "the control plane's rateLimit counts tries by the socket's address: behind a proxy every caller shares it — name clientAddress",
    );
    expect(log.warn).toHaveBeenCalledWith(
      "control.rate-limit-credential-key",
      "the control plane's rateLimit reads the Authorization header as the credential: an authenticator of your own that reads another field must name it in credentialKey",
    );
  });
});

describe("control-plane admission", () => {
  it("handles undefined onError, exact 429 message, malformed expected actor header, and missing known store", async () => {
    expect(() => {
      notifyHost(undefined, new Error("x"), makeReq());
    }).not.toThrow();

    const clock = new VirtualClock();
    const limit = { burst: 1, perSecond: 1 };
    const admission: Admission = {
      authenticator: {
        authenticate: () =>
          Promise.resolve(
            ControlPlaneAuthResult.authenticated({
              actor: { id: "alice" },
              roles: new Set(["viewer"]),
              allowedTenants: "all",
            }),
          ),
      },
      buckets: new TokenBuckets(limit, clock),
      tries: {
        credential: new TokenBuckets(limit, clock),
        known: new TokenBuckets({ burst: 10, perSecond: 10 }, clock),
        address: new TokenBuckets({ burst: 10, perSecond: 10 }, clock),
      },
      known: undefined,
      credentialKey: () => "tok-1",
      clientAddress: () => "10.0.0.1",
      onError: undefined,
    };

    const first = makeRes();
    await expect(admitted(admission, makeReq(), first.res, "GET /x")).resolves.toMatchObject({
      actor: { id: "alice" },
    });

    const limited = makeRes();
    await expect(admitted(admission, makeReq(), limited.res, "GET /x")).resolves.toBeUndefined();
    expect(limited.getStatus()).toBe(429);
    expect(limited.getBody()).toStrictEqual({
      ok: false,
      error: { code: "control.rate-limited", message: "too many requests" },
    });

    await clock.advance(seconds(2));
    const badHeader = makeRes();
    await expect(
      admitted(
        admission,
        makeReq({ [EXPECTED_ACTOR_HEADER]: "%E0%A4%A" }),
        badHeader.res,
        "GET /x",
      ),
    ).resolves.toBeUndefined();
    expect(badHeader.getStatus()).toBe(403);
    expect(badHeader.getBody()).toMatchObject({ error: { code: "control.actor-mismatch" } });

    const known = new KnownCallers(clock);
    const rememberSpy = vi.spyOn(known, "remember");
    const noCredAdmission: Admission = { ...admission, known, credentialKey: () => undefined };
    const noCredRes = makeRes();
    await expect(
      admitted(noCredAdmission, makeReq(), noCredRes.res, "GET /x"),
    ).resolves.toBeDefined();
    expect(rememberSpy).not.toHaveBeenCalled();
  });
});

describe("control-plane audit", () => {
  it("warns with exact message when auditKey is omitted and reads secretTextOf when configured", () => {
    const warn = vi.fn();
    const log = asFixture<FrameworkLog>({ warn });
    pseudonymizer(
      asFixture({
        authenticator: {
          authenticate: () => Promise.resolve(ControlPlaneAuthResult.unauthenticated("no")),
        },
      }),
      log,
    );
    expect(warn).toHaveBeenCalledWith(
      "control.audit-key-missing",
      "the control plane has no auditKey: the pseudonyms of its audit entries (erasures, overridden assignees) change at every start and differ between instances — name a secret",
    );

    const p1 = pseudonymizer(
      asFixture({
        auditKey: secret("AUDIT_KEY"),
        env: { AUDIT_KEY: "a".repeat(32) },
        authenticator: {
          authenticate: () => Promise.resolve(ControlPlaneAuthResult.unauthenticated("no")),
        },
      }),
      log,
    );
    const p2 = pseudonymizer(
      asFixture({
        auditKey: secret("AUDIT_KEY"),
        env: { AUDIT_KEY: "b".repeat(32) },
        authenticator: {
          authenticate: () => Promise.resolve(ControlPlaneAuthResult.unauthenticated("no")),
        },
      }),
      log,
    );
    expect(p1("t1", "u1")).not.toBe(p2("t1", "u1"));
    expect(() =>
      pseudonymizer(
        asFixture({
          auditKey: secret("MISSING_AUDIT_KEY"),
          env: {},
          authenticator: {
            authenticate: () => Promise.resolve(ControlPlaneAuthResult.unauthenticated("no")),
          },
        }),
        log,
      ),
    ).toThrowError(/auditKey/);
  });

  it("bounds audit write wait on clock timeout, releases timer when settled, and pseudonymizes up to 10 bypassed assignees", async () => {
    const clock = new VirtualClock();
    const entries: LogCall[] = [];
    const pipeline = {
      taken: (entry: LogCall) => {
        entries.push(entry);
        return new Promise<boolean>(() => undefined);
      },
    };
    const pseudonymOf = vi.fn((tenant: string, id: string) => `${tenant}:${id}`);
    const audit = new ChangeAudit(
      { pipeline, clock, pseudonymOf },
      asFixture<ChangeRoute>({ action: "pause.answer" }),
      "alice",
      "req-1",
    );

    const pending = audit.attempted(
      asFixture<Change>({
        tenantId: "acme",
        bypasses: Array.from({ length: 12 }, (_, i) => `u${String(i)}`),
      }),
    );
    await clock.advance(seconds(5));
    await expect(pending).resolves.toBe(false);
    const own = entries[0]?.own as Record<string, unknown>;
    expect(own.bypassedAssignees).toBe(
      JSON.stringify(Array.from({ length: 10 }, (_, i) => `acme:u${String(i)}`)),
    );
    expect(own.bypassedAssigneeCount).toBe(12);
    expect(pseudonymOf).toHaveBeenCalledTimes(10);

    const sleepSpy = vi.spyOn(clock, "sleep");
    const fastAudit = new ChangeAudit(
      { pipeline: { taken: () => Promise.resolve(true) }, clock, pseudonymOf },
      asFixture<ChangeRoute>({ action: "pause.answer" }),
      "alice",
      "req-2",
    );
    await expect(fastAudit.attempted(asFixture<Change>({ tenantId: "acme" }))).resolves.toBe(true);
    expect(sleepSpy.mock.calls[0]?.[1]?.aborted).toBe(true);
  });
});

describe("control-plane ControlPlaneAuthenticator decorator", () => {
  it("records name, deps, option keys, and optional description", () => {
    class Dep {
      readonly tag = "dep";
    }

    @ControlPlaneAuthenticator({ name: "plain-auth" })
    class PlainAuth {
      authenticate() {
        return Promise.resolve(ControlPlaneAuthResult.unauthenticated("no"));
      }
    }

    @ControlPlaneAuthenticator({ name: "desc-auth", deps: [Dep], description: "custom auth" })
    class DescAuth {
      constructor(readonly dep: Dep) {}
      authenticate() {
        return Promise.resolve(ControlPlaneAuthResult.unauthenticated("no"));
      }
    }

    expect(controlPlaneAuthenticatorOf(PlainAuth)).toStrictEqual({ name: "plain-auth", deps: [] });
    expect(controlPlaneAuthenticatorOf(DescAuth)).toStrictEqual({
      name: "desc-auth",
      deps: [Dep],
      description: "custom auth",
    });
    expect(recordedOptionsOf(PlainAuth)[0]?.decorator).toBe("ControlPlaneAuthenticator");
  });
});

describe("control-plane KnownCallers", () => {
  it("expires strictly at TTL boundary and evicts oldest entry past 10,000 keys", async () => {
    const clock = new VirtualClock();
    const known = new KnownCallers(clock);

    expect(known.has("missing")).toBe(false);
    known.remember("first");
    expect(known.has("first")).toBe(true);

    const ttl = minutes(5);
    await clock.advance(ms(ttl - 1));
    expect(known.has("first")).toBe(true);
    await clock.advance(ms(1));
    expect(known.has("first")).toBe(false);

    known.remember("oldest");
    known.remember("second");
    known.remember("oldest");
    for (let i = 0; i < 9_998; i += 1) known.remember(`k-${String(i)}`);
    expect(known.has("oldest")).toBe(true);
    expect(known.has("second")).toBe(true);

    known.remember("overflow");
    expect(known.has("second")).toBe(false);
    expect(known.has("oldest")).toBe(true);
    expect(known.has("k-0")).toBe(true);
    expect(known.has("overflow")).toBe(true);

    known.forget("overflow");
    expect(known.has("overflow")).toBe(false);
  });
});

describe("control-plane TokenBuckets", () => {
  it("computes refill wait from (1 - tokens) and evicts oldest bucket only past 10,000 keys", async () => {
    const clock = new VirtualClock();
    const buckets = new TokenBuckets({ burst: 1, perSecond: 0.5 }, clock);
    expect(buckets.take("a")).toBeUndefined();
    await clock.advance(seconds(1));
    expect(buckets.wait("a")).toBe(1);

    const atLimit = new TokenBuckets({ burst: 1, perSecond: 1 }, clock);
    atLimit.take("oldest");
    for (let i = 0; i < 9_999; i += 1) atLimit.take(`k-${String(i)}`);
    // exactly 10,000 buckets: oldest is retained
    expect(atLimit.wait("oldest")).toBe(1);

    const overLimit = new TokenBuckets({ burst: 1, perSecond: 1 }, clock);
    overLimit.take("oldest");
    overLimit.take("second");
    overLimit.take("oldest");
    for (let i = 0; i < 9_998; i += 1) overLimit.take(`k-${String(i)}`);
    overLimit.take("overflow");
    // 10,001 buckets: refreshed oldest stays, unrefreshed second is evicted
    expect(overLimit.wait("k-0")).toBe(1);
    expect(overLimit.wait("oldest")).toBe(1);
    expect(overLimit.wait("second")).toBeUndefined();
  });
});

describe("control-plane tries reserved()", () => {
  const setup = (known = new KnownCallers(new VirtualClock())) => {
    const clock = new VirtualClock();
    const makeAdmission = (cred?: string, burst = 1): Admission => ({
      authenticator: {
        authenticate: () => Promise.resolve(ControlPlaneAuthResult.unauthenticated("no")),
      },
      buckets: undefined,
      tries: {
        credential: new TokenBuckets({ burst, perSecond: 1 }, clock),
        known: new TokenBuckets({ burst: 2, perSecond: 1 }, clock),
        address: new TokenBuckets({ burst: 2, perSecond: 1 }, clock),
      },
      known,
      credentialKey: () => cred,
      clientAddress: () => "10.0.0.1",
      onError: undefined,
    });
    const reserve = (admission: Admission) => {
      const got = reserved(admission, makeReq());
      if (got === undefined || "wait" in got) throw new Error("expected reservation");
      return got;
    };
    return { clock, known, makeAdmission, reserve };
  };

  it("hashes different credentials to distinct pairs", () => {
    const { known, makeAdmission, reserve } = setup();
    const tryA = reserve(makeAdmission("cred-A"));
    const pairA = tryA.pair ?? "";
    expect(pairA).toBe(`10.0.0.1\0${createHash("sha256").update("cred-A").digest("hex")}`);
    known.remember(pairA);

    const admB = makeAdmission("cred-B");
    const tryB = reserve(admB);
    expect(tryB.pair).not.toBe(pairA);
    expect(admB.known?.has(tryB.pair ?? "")).toBe(false);
  });

  it("refunds and refuses known tries while forgetting the pair", () => {
    const { known, makeAdmission, reserve } = setup();
    const first = reserve(makeAdmission("cred-A"));
    const pair = first.pair ?? "";
    known.remember(pair);

    const admKnown = makeAdmission("cred-A");
    const knownTry1 = reserve(admKnown);
    reserve(admKnown);
    expect(reserved(admKnown, makeReq())).toMatchObject({ wait: expect.any(Number) });
    knownTry1.refund();
    const knownTry3 = reserve(admKnown);

    knownTry3.refused();
    expect(known.has(pair)).toBe(false);
    expect(admKnown.tries?.known.wait(pair)).toBeUndefined();
    expect(admKnown.tries?.credential.wait(pair)).toBe(1);
    admKnown.tries?.address.take("10.0.0.1");
    expect(admKnown.tries?.address.wait("10.0.0.1")).toBe(1);
  });

  it("refunds stranger address and credential tokens cleanly", () => {
    const { makeAdmission, reserve } = setup();
    const admNoCred = makeAdmission(undefined);
    const s1 = reserve(admNoCred);
    reserve(admNoCred);
    expect(reserved(admNoCred, makeReq())).toMatchObject({ wait: expect.any(Number) });
    const credRefundSpy = admNoCred.tries
      ? vi.spyOn(admNoCred.tries.credential, "refund")
      : undefined;
    s1.refund();
    expect(admNoCred.tries?.address.wait("10.0.0.1")).toBeUndefined();
    expect(credRefundSpy).not.toHaveBeenCalled();

    const admFullAddr = makeAdmission("cred-C");
    admFullAddr.tries?.address.take("10.0.0.1");
    admFullAddr.tries?.address.take("10.0.0.1");
    expect(reserved(admFullAddr, makeReq())).toMatchObject({ wait: expect.any(Number) });
    const peek = reserve(makeAdmission("cred-C"));
    expect(admFullAddr.tries?.credential.wait(peek.pair ?? "")).toBeUndefined();
  });
});

describe("control-plane oidc-claims", () => {
  const policy: ClaimsPolicy = {
    issuer: "https://issuer.example",
    audience: "agboss",
    actorIdClaim: "sub",
    orgIdClaim: undefined,
    rolesClaim: "roles",
    authorizedParty: undefined,
    roleMap: undefined,
    grantMap: { "can-override": "override-assignee" },
    tenantsClaim: "tenants",
    defaultAllowedTenants: undefined,
    toleranceSeconds: 0,
  };

  it("rejects non-string actor ids and ignores non-string or prototype-key role entries when extracting grants", () => {
    const now = 1_000;
    const base = {
      iss: "https://issuer.example",
      aud: "agboss",
      exp: now + 60,
      roles: ["viewer", 123, "toString", "can-override"],
      tenants: ["acme"],
    };
    expect(principalOf({ ...base, sub: 123 }, policy, now).kind).toBe(
      ControlPlaneAuthKind.Unauthenticated,
    );

    const ok = principalOf({ ...base, sub: "alice" }, policy, now);
    expect(ok.kind).toBe(ControlPlaneAuthKind.Authenticated);
    if (ok.kind === ControlPlaneAuthKind.Authenticated) {
      expect([...(ok.principal.grants ?? [])]).toStrictEqual(["override-assignee"]);
    }

    const strictPolicy = asFixture<ClaimsPolicy>({
      ...policy,
      grantMap: { "123": "override-assignee", "bad-grant": "not-a-grant" },
    });
    const noGrants = principalOf(
      { ...base, sub: "alice", roles: ["viewer", 123, "toString", "bad-grant"] },
      strictPolicy,
      now,
    );
    expect(noGrants.kind).toBe(ControlPlaneAuthKind.Authenticated);
    if (noGrants.kind === ControlPlaneAuthKind.Authenticated) {
      expect(noGrants.principal.grants).toBeUndefined();
    }
  });
});
