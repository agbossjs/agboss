/**
 * #1626 (AC2, AC3): what a verified token's claims make of a principal — the actor, its role by the
 * claim or the issuer's map, the tenants — and the settings read at the start.
 */
import { createServer } from "node:http";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { describe, expect, it } from "vitest";
import { ControlPlaneAuthKind } from "../../../src/http/control-plane/auth-result.js";
import { JwksCache, jwksUriOf } from "../../../src/http/control-plane/jwks-cache.js";
import {
  OidcJwtControlPlaneAuthenticator,
  type OidcJwtControlPlaneOptions,
} from "../../../src/http/control-plane/oidc-jwt.js";
import { hours, minutes, seconds } from "../../../src/units/index.js";
import { VirtualClock } from "../../../src/testing/index.js";
import {
  AUDIENCE,
  bearer,
  ISSUER,
  JwksServer,
  signerOf,
  tokenOf,
  validClaims,
} from "./jwt-fixture.js";

const signer = signerOf("ES256", "k1");

async function answerOf(
  extra: Record<string, unknown>,
  options: Partial<OidcJwtControlPlaneOptions> = {},
) {
  const jwks = await JwksServer.start();
  try {
    jwks.keys = [signer.jwk];
    const clock = new VirtualClock();
    const auth = new OidcJwtControlPlaneAuthenticator({
      ...(options.roleMap === undefined ? { trustRawRoleNames: true } : {}),
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: jwks.uri,
      clock,
      ...options,
    });
    return await auth.authenticate(bearer(tokenOf(signer, validClaims(clock, extra))));
  } finally {
    await jwks.stop();
  }
}

describe("#1626: the principal of a token", () => {
  it("takes the actor from sub, the organisation from the named claim, roles and tenants from theirs", async () => {
    const answer = await answerOf(
      { roles: "operator", tenants: ["acme", "beta"], org_id: "ops" },
      { orgIdClaim: "org_id" },
    );
    expect(answer).toMatchObject({
      kind: ControlPlaneAuthKind.Authenticated,
      principal: {
        actor: { id: "sre-alice", orgId: "ops" },
        roles: new Set(["operator"]),
        allowedTenants: new Set(["acme", "beta"]),
      },
    });
  });

  it("leaves the organisation out when no claim is named, and reads another actor claim", async () => {
    const answer = await answerOf({ org_id: "ops", email: "a@b.c" }, { actorIdClaim: "email" });
    expect(answer).toMatchObject({ principal: { actor: { id: "a@b.c" } } });
    expect(answer).not.toHaveProperty("principal.actor.orgId");
  });

  it("maps the issuer's role names, ignores others, and unions what a list names", async () => {
    const roleMap = { "ops-team": ["operator", "viewer"], dpo: "eraser" } as const;
    const answer = await answerOf(
      { groups: ["dpo", "ops-team", "random", 7, "admin"] },
      { rolesClaim: "groups", roleMap },
    );
    expect(answer).toMatchObject({
      principal: { roles: new Set(["eraser", "operator", "viewer"]) },
    });
    const inherited = await answerOf({ roles: ["toString", "constructor"] }, { roleMap });
    expect(inherited).toMatchObject({ kind: ControlPlaneAuthKind.Forbidden });
  });

  it("grants what the grantMap names of the role claim, and nothing by a capability's own name", async () => {
    const roles = ["admin", "pause-override", "override-assignee", "toString"];
    const mapped = await answerOf(
      { roles },
      { grantMap: { "pause-override": "override-assignee" } },
    );
    expect(mapped).toMatchObject({
      principal: { roles: new Set(["admin"]), grants: new Set(["override-assignee"]) },
    });
    const others = await answerOf({ roles }, { grantMap: { other: "override-assignee" } });
    expect(others).toMatchObject({ kind: ControlPlaneAuthKind.Authenticated });
    expect(others).not.toHaveProperty("principal.grants");
    expect(await answerOf({ roles })).not.toHaveProperty("principal.grants");
  });

  it("a grant alone is no role: the caller is forbidden", async () => {
    const grantMap = { "pause-override": "override-assignee" } as const;
    expect(await answerOf({ roles: ["pause-override"] }, { grantMap })).toMatchObject({
      kind: ControlPlaneAuthKind.Forbidden,
    });
  });

  it("without a map, only the four role names are roles", async () => {
    expect(await answerOf({ roles: ["root", "viewer"] })).toMatchObject({
      principal: { roles: new Set(["viewer"]) },
    });
    expect(await answerOf({ roles: ["root"] })).toEqual({
      kind: ControlPlaneAuthKind.Forbidden,
      reason: "the token grants no control-plane role",
    });
    expect(await answerOf({ roles: undefined })).toMatchObject({
      kind: ControlPlaneAuthKind.Forbidden,
    });
  });

  it("forbids a token with no tenant, or one that names a tenant that is no key; the default fills a missing claim", async () => {
    expect(await answerOf({ tenants: undefined })).toEqual({
      kind: ControlPlaneAuthKind.Forbidden,
      reason: "the token grants no tenant",
    });
    expect(await answerOf({ tenants: [] })).toMatchObject({ kind: ControlPlaneAuthKind.Forbidden });
    for (const tenants of [7, true, null, {}])
      expect(await answerOf({ tenants })).toMatchObject({ kind: ControlPlaneAuthKind.Forbidden });
    expect(await answerOf({ tenants: ["acme", " x"] })).toMatchObject({
      kind: ControlPlaneAuthKind.Forbidden,
    });
    expect(await answerOf({ tenants: ["acme", 4] })).toMatchObject({
      kind: ControlPlaneAuthKind.Forbidden,
    });
    expect(await answerOf({ tenants: ["acme", "*"] })).toMatchObject({
      kind: ControlPlaneAuthKind.Forbidden,
    });
    expect(await answerOf({ tenants: "acme" })).toMatchObject({
      principal: { allowedTenants: new Set(["acme"]) },
    });
    expect(
      await answerOf({ tenants: undefined }, { defaultAllowedTenants: ["acme"] }),
    ).toMatchObject({ principal: { allowedTenants: new Set(["acme"]) } });
    expect(await answerOf({ tenants: undefined }, { defaultAllowedTenants: "all" })).toMatchObject({
      principal: { allowedTenants: "all" },
    });
    expect(await answerOf({ tenants: ["*"] })).toMatchObject({
      principal: { allowedTenants: "all" },
    });
    expect(await answerOf({ tenants: ["beta"] }, { defaultAllowedTenants: "all" })).toMatchObject({
      principal: { allowedTenants: new Set(["beta"]) },
    });
    expect(
      await answerOf(
        { tenants: undefined },
        { tenantsClaim: "orgs", defaultAllowedTenants: ["acme"] },
      ),
    ).toMatchObject({ principal: { allowedTenants: new Set(["acme"]) } });
    expect(await answerOf({ orgs: ["z"] }, { tenantsClaim: "orgs" })).toMatchObject({
      principal: { allowedTenants: new Set(["z"]) },
    });
  });

  it("reads no organisation from a claim it was not told to, even one named like an absent setting", async () => {
    const answer = await answerOf({ undefined: "x", "": "y", org_id: "z" });
    expect(answer).toMatchObject({ principal: { actor: { id: "sre-alice" } } });
    expect(answer).not.toHaveProperty("principal.actor.orgId");
  });

  it("maps a role by its text only: a number is no key of the map", async () => {
    const roleMap = { "7": "admin" } as const;
    expect(await answerOf({ groups: [7] }, { rolesClaim: "groups", roleMap })).toMatchObject({
      kind: ControlPlaneAuthKind.Forbidden,
    });
    expect(await answerOf({ groups: ["7"] }, { rolesClaim: "groups", roleMap })).toMatchObject({
      principal: { roles: new Set(["admin"]) },
    });
    expect(await answerOf({ roles: [7, "viewer"] })).toMatchObject({
      principal: { roles: new Set(["viewer"]) },
    });
  });

  it("takes the claims' tolerance from its option, and refuses an exp that is no finite number", async () => {
    const now = Math.floor(Date.parse("2026-01-05T09:00:00.000Z") / 1000);
    const tolerance = { clockTolerance: seconds(5) };
    expect(await answerOf({ exp: now - 10 }, tolerance)).toMatchObject({
      kind: ControlPlaneAuthKind.Unauthenticated,
    });
    expect(await answerOf({ exp: now - 10 })).toMatchObject({
      kind: ControlPlaneAuthKind.Authenticated,
    });
    expect(await answerOf({ exp: null })).toMatchObject({
      kind: ControlPlaneAuthKind.Unauthenticated,
    });
    expect(await answerOf({ exp: now + 100, nbf: now + 10 }, tolerance)).toMatchObject({
      kind: ControlPlaneAuthKind.Unauthenticated,
    });
    expect(await answerOf({ exp: now + 100, nbf: now + 4 }, tolerance)).toMatchObject({
      kind: ControlPlaneAuthKind.Authenticated,
    });
  });

  it("refuses an actor that is no key text or no string, and an organisation that is none", async () => {
    const invalid = {
      kind: ControlPlaneAuthKind.Unauthenticated,
      reason: "the credentials are not valid",
    };
    expect(await answerOf({ sub: "" })).toMatchObject(invalid);
    expect(await answerOf({ sub: " alice" })).toMatchObject(invalid);
    expect(await answerOf({ sub: 42 })).toMatchObject(invalid);
    expect(await answerOf({ sub: undefined })).toMatchObject(invalid);
    expect(await answerOf({ org_id: "o\u0000" }, { orgIdClaim: "org_id" })).toMatchObject(invalid);
    expect(await answerOf({ org_id: 5 }, { orgIdClaim: "org_id" })).toMatchObject(invalid);
  });
});

describe("#1626: the settings of the OIDC authenticator", () => {
  const base = { issuer: ISSUER, audience: AUDIENCE, jwksUri: "https://issuer.example.test/jwks" };

  it("needs a roleMap or an explicit trust in the role names, never both", () => {
    const make = (extra: object) => () =>
      new OidcJwtControlPlaneAuthenticator({ ...base, ...extra });
    expect(make({})).toThrow("[control.oidc-invalid] name a roleMap");
    expect(make({})).toThrow(ConfigError.Option);
    expect(make({ trustRawRoleNames: false })).toThrow("name a roleMap");
    expect(make({ trustRawRoleNames: true })).not.toThrow();
    expect(make({ roleMap: { ops: "operator" } })).not.toThrow();
    expect(make({ roleMap: {}, trustRawRoleNames: true })).toThrow("exclude each other");
  });

  it("holds the key cache's ttl to the gap between renewals and the tolerance to zero or more", () => {
    const make = (extra: object) => () =>
      new OidcJwtControlPlaneAuthenticator({ ...base, trustRawRoleNames: true, ...extra });
    expect(make({ jwksCacheTtl: seconds(9) })).toThrow("jwksCacheTtl is at least 10 seconds");
    expect(make({ jwksCacheTtl: seconds(10) })).not.toThrow();
    expect(make({ jwksCacheTtl: Number.NaN })).toThrow("jwksCacheTtl");
    expect(make({ clockTolerance: -1 })).toThrow("clockTolerance is not negative");
    expect(make({ clockTolerance: 0 })).not.toThrow();
    expect(make({ clockTolerance: Number.NaN })).toThrow("clockTolerance");
  });

  it("refuses a tolerance or a ttl that never ends: an expired token or a revoked key would be taken for ever", () => {
    const make = (extra: object) => () =>
      new OidcJwtControlPlaneAuthenticator({ ...base, trustRawRoleNames: true, ...extra });
    for (const clockTolerance of [Number.POSITIVE_INFINITY, minutes(5) + 1])
      expect(make({ clockTolerance })).toThrow("clockTolerance is at most 5 minutes");
    expect(make({ clockTolerance: minutes(5) })).not.toThrow();
    for (const jwksCacheTtl of [Number.POSITIVE_INFINITY, hours(24) + 1])
      expect(make({ jwksCacheTtl })).toThrow("jwksCacheTtl is at most 24 hours");
    expect(make({ jwksCacheTtl: hours(24) })).not.toThrow();
  });

  it("checks the typ header and the azp claim only when asked", async () => {
    const now = Math.floor(Date.parse("2026-01-05T09:00:00.000Z") / 1000);
    const typed = { tokenType: "AT+JWT", authorizedParty: "client-1" };
    const ok = { azp: "client-1", exp: now + 100 };
    const kind = async (
      claims: object,
      header: object = { typ: "at+jwt" },
      extra: object = typed,
    ) => {
      const jwks = await JwksServer.start();
      try {
        jwks.keys = [signer.jwk];
        const clock = new VirtualClock();
        const auth = new OidcJwtControlPlaneAuthenticator({
          ...base,
          jwksUri: jwks.uri,
          trustRawRoleNames: true,
          clock,
          ...extra,
        });
        return (
          await auth.authenticate(
            bearer(
              tokenOf(
                signer,
                validClaims(clock, claims as Record<string, unknown>),
                header as Record<string, unknown>,
              ),
            ),
          )
        ).kind;
      } finally {
        await jwks.stop();
      }
    };
    expect(await kind(ok)).toBe(ControlPlaneAuthKind.Authenticated);
    expect(await kind(ok, { typ: "At+Jwt" })).toBe(ControlPlaneAuthKind.Authenticated);
    expect(await kind(ok, { typ: "JWT" })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await kind(ok, { typ: undefined })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await kind(ok, { typ: 7 })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await kind({ azp: "client-2" })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await kind({ azp: undefined })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await kind({ azp: "x" }, { typ: "JWT" }, {})).toBe(ControlPlaneAuthKind.Authenticated);
  });

  const options = {
    trustRawRoleNames: true,
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUri: "https://issuer.example.test/jwks",
  };

  it("reads an EnvRef from the environment, and fails the start when it is unset or empty", () => {
    const ref = (variable: string) => ({ variable }) as never;
    const env = { ISS: ISSUER, AUD: AUDIENCE, URI: "https://issuer.example.test/jwks", EMPTY: "" };
    expect(
      () =>
        new OidcJwtControlPlaneAuthenticator({
          trustRawRoleNames: true,
          issuer: ref("ISS"),
          audience: ref("AUD"),
          jwksUri: ref("URI"),
          env,
        }),
    ).not.toThrow();
    expect(
      () => new OidcJwtControlPlaneAuthenticator({ ...options, issuer: ref("MISSING"), env }),
    ).toThrow("issuer has no value: the variable MISSING is not set");
    expect(
      () => new OidcJwtControlPlaneAuthenticator({ ...options, audience: ref("EMPTY"), env }),
    ).toThrow("audience has no value");
    expect(() => new OidcJwtControlPlaneAuthenticator({ ...options, issuer: "" })).toThrow(
      "issuer is empty",
    );
    expect(
      () => new OidcJwtControlPlaneAuthenticator({ ...options, jwksUri: ref("MISSING"), env }),
    ).toThrow("jwksUri has no value: the variable MISSING is not set");
    for (const make of [
      () => new OidcJwtControlPlaneAuthenticator({ ...options, issuer: "" }),
      () => new OidcJwtControlPlaneAuthenticator({ ...options, issuer: ref("MISSING"), env }),
    ])
      expect(make).toThrow(ConfigError.Option);
  });

  it.each([
    "http://issuer.example.test/jwks",
    "ftp://127.0.0.1/jwks",
    "https://user:pass@issuer.example.test/jwks",
    "not a url",
    "/relative",
  ])("refuses the key set URL %s", (uri) => {
    expect(() => jwksUriOf(uri)).toThrow("[control.jwks-uri-insecure]");
  });

  it("takes https, and http only to this machine", () => {
    expect(jwksUriOf("https://issuer.example.test/jwks")).toBe("https://issuer.example.test/jwks");
    for (const host of ["localhost", "127.0.0.1", "[::1]"])
      expect(jwksUriOf(`http://${host}:9/jwks`)).toBe(`http://${host}:9/jwks`);
  });
});

describe("#1626: the key set's transport", () => {
  it("follows no redirect and gives up on a server that never answers, on the clock", async () => {
    const redirect = createServer((_req, res) =>
      res.writeHead(302, { location: "http://127.0.0.1:1/x" }).end(),
    );
    await new Promise<void>((resolve) => redirect.listen(0, "127.0.0.1", resolve));
    const address = redirect.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const clock = new VirtualClock();
    const cache = (uri: string, fetcher: typeof fetch) =>
      new JwksCache({
        uri,
        clock,
        ttl: seconds(60),
        refreshGap: seconds(10),
        fetchTimeout: seconds(5),
        fetch: fetcher,
      });
    await expect(
      cache(`http://127.0.0.1:${String(port)}/jwks`, fetch).keysFor(undefined),
    ).rejects.toThrow("could not be fetched");
    redirect.close();
    const hanging: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    const pending = cache("http://127.0.0.1:1/jwks", hanging).keysFor(undefined);
    const outcome = expect(pending).rejects.toThrow("could not be fetched");
    await clock.advance(seconds(5));
    await outcome;
  });

  it("asks the issuer once for callers that arrive together", async () => {
    const jwks = await JwksServer.start();
    try {
      jwks.keys = [signer.jwk];
      const clock = new VirtualClock();
      const cache = new JwksCache({
        uri: jwks.uri,
        clock,
        ttl: seconds(60),
        refreshGap: seconds(10),
        fetchTimeout: seconds(5),
        fetch,
      });
      const [first, second] = await Promise.all([cache.keysFor("k1"), cache.keysFor("k1")]);
      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);
      expect(jwks.requests).toBe(1);
    } finally {
      await jwks.stop();
    }
  });
});
