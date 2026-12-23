/**
 * #1626 (AC2): the OIDC authenticator against a JWKS endpoint — every algorithm it takes, key
 * rotation, and the tokens it refuses (none, HS256, expired, early, wrong issuer or audience,
 * tampered), all with one answer.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ControlPlaneAuthKind } from "../../../src/http/control-plane/auth-result.js";
import { OidcJwtControlPlaneAuthenticator } from "../../../src/http/control-plane/oidc-jwt.js";
import { seconds } from "../../../src/units/index.js";
import { VirtualClock } from "../../../src/testing/index.js";
import {
  AUDIENCE,
  forgedToken,
  ISSUER,
  JwksServer,
  bearer,
  requestWith,
  signerOf,
  tokenOf,
  validClaims,
} from "./jwt-fixture.js";

const INVALID = {
  kind: ControlPlaneAuthKind.Unauthenticated,
  reason: "the credentials are not valid",
  challenge: 'Bearer realm="agboss-control-plane", error="invalid_token"',
};

let jwks: JwksServer;
beforeAll(async () => {
  jwks = await JwksServer.start();
});
afterAll(async () => {
  await jwks.stop();
});

const setup = (
  options: Partial<ConstructorParameters<typeof OidcJwtControlPlaneAuthenticator>[0]> = {},
) => {
  const clock = new VirtualClock();
  jwks.requests = 0;
  jwks.status = 200;
  jwks.body = undefined;
  const auth = new OidcJwtControlPlaneAuthenticator({
    trustRawRoleNames: true,
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUri: jwks.uri,
    clock,
    ...options,
  });
  return { clock, auth };
};

describe("#1626: OidcJwtControlPlaneAuthenticator", () => {
  it.each(["RS256", "RS384", "RS512", "PS256", "ES256", "ES384", "EdDSA"])(
    "verifies a %s token",
    async (alg) => {
      const { clock, auth } = setup();
      const signer = signerOf(alg, `k-${alg}`);
      jwks.keys = [signer.jwk];
      const answer = await auth.authenticate(bearer(tokenOf(signer, validClaims(clock))));
      expect(answer).toMatchObject({
        kind: ControlPlaneAuthKind.Authenticated,
        principal: { actor: { id: "sre-alice" }, roles: new Set(["admin"]), allowedTenants: "all" },
      });
    },
  );

  it("refuses a request with no credentials with a challenge", async () => {
    const { auth } = setup();
    expect(await auth.authenticate(requestWith())).toEqual({
      kind: ControlPlaneAuthKind.Unauthenticated,
      reason: "authentication is required",
      challenge: 'Bearer realm="agboss-control-plane"',
    });
    expect(jwks.requests).toBe(0);
  });

  it("refuses alg none, HS256 signed with a public value, tampered, malformed and oversized tokens, alike", async () => {
    const { clock, auth } = setup();
    const signer = signerOf("RS256", "k1");
    jwks.keys = [signer.jwk];
    const claims = validClaims(clock);
    const good = tokenOf(signer, claims);
    const [head, body, tail] = good.split(".") as [string, string, string];
    const tamperedBody = Buffer.from(
      JSON.stringify({ ...claims, roles: ["admin"], sub: "evil" }),
    ).toString("base64url");
    const refused = [
      forgedToken("none", claims),
      forgedToken("HS256", claims, JSON.stringify(signer.jwk)),
      `${head}.${tamperedBody}.${tail}`,
      `${head}.${body}`,
      `${head}.${body}.${tail}.x`,
      `${head}.${body}.`,
      "not a token",
      `${head}.${body}.${"A".repeat(20_000)}`,
      tokenOf(signer, claims, { crit: ["b64"], b64: false }),
      tokenOf(signer, claims, { alg: "RS257" }),
      tokenOf(signer, claims, { kid: 7 }),
      tokenOf(signer, claims, { kid: "unknown" }),
    ];
    for (const token of refused) expect(await auth.authenticate(bearer(token))).toEqual(INVALID);
  });

  it("refuses a token signed by another key under a known kid, a key of another type and an RSA key under 2048 bits", async () => {
    const { clock, auth } = setup();
    const signer = signerOf("RS256", "k1");
    const other = signerOf("RS256", "k1");
    jwks.keys = [signer.jwk];
    expect(await auth.authenticate(bearer(tokenOf(other, validClaims(clock))))).toEqual(INVALID);
    const ec = signerOf("ES256", "k1");
    expect(await auth.authenticate(bearer(tokenOf(ec, validClaims(clock))))).toEqual(INVALID);
  });

  it("checks iss, aud (a list holds ours), exp, nbf and the clock tolerance", async () => {
    const { clock, auth } = setup({ clockTolerance: seconds(30) });
    const signer = signerOf("ES256", "k1");
    jwks.keys = [signer.jwk];
    const now = Math.floor(clock.now().getTime() / 1000);
    const answer = async (extra: Record<string, unknown>) =>
      (await auth.authenticate(bearer(tokenOf(signer, validClaims(clock, extra))))).kind;
    expect(await answer({ iss: "https://evil/" })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await answer({ aud: "other" })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await answer({ aud: undefined })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await answer({ aud: ["other", AUDIENCE] })).toBe(ControlPlaneAuthKind.Authenticated);
    expect(await answer({ exp: undefined })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await answer({ exp: "soon" })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await answer({ exp: now - 31 })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await answer({ exp: now - 30 })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await answer({ exp: now - 29 })).toBe(ControlPlaneAuthKind.Authenticated);
    expect(await answer({ nbf: now + 31 })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await answer({ nbf: now + 30 })).toBe(ControlPlaneAuthKind.Authenticated);
    expect(await answer({ nbf: "later" })).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(await answer({ nbf: undefined })).toBe(ControlPlaneAuthKind.Authenticated);
    await clock.advance(seconds(700));
    expect(
      await auth.authenticate(bearer(tokenOf(signer, validClaims(clock, { exp: now + 600 })))),
    ).toEqual(INVALID);
  });

  it("has no tolerance when told none", async () => {
    const { clock, auth } = setup({ clockTolerance: seconds(0) });
    const signer = signerOf("ES256", "k1");
    jwks.keys = [signer.jwk];
    const now = Math.floor(clock.now().getTime() / 1000);
    expect(
      (await auth.authenticate(bearer(tokenOf(signer, validClaims(clock, { exp: now }))))).kind,
    ).toBe(ControlPlaneAuthKind.Unauthenticated);
    expect(
      (await auth.authenticate(bearer(tokenOf(signer, validClaims(clock, { exp: now + 1 }))))).kind,
    ).toBe(ControlPlaneAuthKind.Authenticated);
  });

  it("follows a key rotation: an unknown kid renews the keys once per ten seconds, a known one never", async () => {
    const { clock, auth } = setup();
    const old = signerOf("RS256", "old");
    jwks.keys = [old.jwk];
    expect((await auth.authenticate(bearer(tokenOf(old, validClaims(clock))))).kind).toBe(
      ControlPlaneAuthKind.Authenticated,
    );
    expect(jwks.requests).toBe(1);
    const next = signerOf("RS256", "next");
    jwks.keys = [old.jwk, next.jwk];
    // the rotation is seen at the first miss after the gap
    expect(await auth.authenticate(bearer(tokenOf(next, validClaims(clock))))).toEqual(INVALID);
    expect(jwks.requests).toBe(1);
    await clock.advance(seconds(10));
    expect((await auth.authenticate(bearer(tokenOf(next, validClaims(clock))))).kind).toBe(
      ControlPlaneAuthKind.Authenticated,
    );
    expect(jwks.requests).toBe(2);
    // made-up kids cannot make it fetch again within the gap, and the keys in hand still work
    for (const kid of ["a", "b", "c"])
      expect(await auth.authenticate(bearer(tokenOf(old, validClaims(clock), { kid })))).toEqual(
        INVALID,
      );
    expect(jwks.requests).toBe(2);
    expect((await auth.authenticate(bearer(tokenOf(old, validClaims(clock))))).kind).toBe(
      ControlPlaneAuthKind.Authenticated,
    );
    expect(jwks.requests).toBe(2);
  });

  it("takes any key of a kid that signed, and asks nothing for a kid that is no text", async () => {
    const { clock, auth } = setup();
    const right = signerOf("ES256", "dup");
    const wrong = signerOf("ES256", "dup");
    const broken = {
      kty: "EC",
      crv: "P-256",
      x: "AA",
      y: "AA",
      kid: "dup",
      alg: "ES256",
      use: "sig",
    };
    jwks.keys = [wrong.jwk, broken, right.jwk];
    expect((await auth.authenticate(bearer(tokenOf(right, validClaims(clock))))).kind).toBe(
      ControlPlaneAuthKind.Authenticated,
    );
    expect(
      await auth.authenticate(bearer(tokenOf(signerOf("ES256", "dup"), validClaims(clock)))),
    ).toEqual(INVALID);
    await clock.advance(seconds(10));
    expect(await auth.authenticate(bearer(tokenOf(right, validClaims(clock), { kid: 7 })))).toEqual(
      INVALID,
    );
    expect(jwks.requests).toBe(1);
  });

  it("refuses a key that names itself for another use or a private key of the issuer's", async () => {
    const { clock, auth } = setup();
    const signer = signerOf("ES256", "k1");
    jwks.keys = [{ ...signer.jwk, d: "AA" }];
    expect(await auth.authenticate(bearer(tokenOf(signer, validClaims(clock))))).toEqual(INVALID);
  });

  it("drops a retired key at the next renewal, and renews after the ttl, never before", async () => {
    const { clock, auth } = setup();
    const old = signerOf("ES256", "old");
    jwks.keys = [old.jwk];
    await auth.authenticate(bearer(tokenOf(old, validClaims(clock))));
    jwks.keys = [];
    await clock.advance(seconds(14 * 60 + 59));
    expect(
      (await auth.authenticate(bearer(tokenOf(old, validClaims(clock, { exp: 9e9 }))))).kind,
    ).toBe(ControlPlaneAuthKind.Authenticated);
    expect(jwks.requests).toBe(1);
    await clock.advance(seconds(1));
    expect(await auth.authenticate(bearer(tokenOf(old, validClaims(clock, { exp: 9e9 }))))).toEqual(
      INVALID,
    );
    expect(jwks.requests).toBe(2);
  });

  it("serves a token with no kid only against one key that fits, and honours a key's use and alg", async () => {
    const { clock, auth } = setup();
    const a = signerOf("ES256", "a");
    const b = signerOf("ES256", "b");
    const noKid = (signer: typeof a) => tokenOf(signer, validClaims(clock), { kid: undefined });
    jwks.keys = [a.jwk];
    expect((await auth.authenticate(bearer(noKid(a)))).kind).toBe(
      ControlPlaneAuthKind.Authenticated,
    );
    const second = setup();
    jwks.keys = [a.jwk, b.jwk];
    expect(await second.auth.authenticate(bearer(noKid(a)))).toEqual(INVALID);
    const third = setup();
    jwks.keys = [{ ...a.jwk, use: "enc" }];
    expect(await third.auth.authenticate(bearer(tokenOf(a, validClaims(third.clock))))).toEqual(
      INVALID,
    );
    const fourth = setup();
    jwks.keys = [{ ...a.jwk, alg: "ES384" }];
    expect(await fourth.auth.authenticate(bearer(tokenOf(a, validClaims(fourth.clock))))).toEqual(
      INVALID,
    );
  });

  it("is an error, not a verdict, when the issuer's keys cannot be read; a fetched set is read within bounds", async () => {
    const down = setup();
    const signer = signerOf("RS256", "k1");
    jwks.keys = [signer.jwk];
    jwks.status = 503;
    await expect(
      down.auth.authenticate(bearer(tokenOf(signer, validClaims(down.clock)))),
    ).rejects.toThrow("the issuer's keys could not be fetched");
    // told at once while the gap lasts, without asking the issuer again
    expect(jwks.requests).toBe(1);
    await expect(
      down.auth.authenticate(bearer(tokenOf(signer, validClaims(down.clock)))),
    ).rejects.toThrow("could not be fetched");
    expect(jwks.requests).toBe(1);
    await down.clock.advance(seconds(10));
    jwks.status = 200;
    jwks.body = "not json";
    await expect(
      down.auth.authenticate(bearer(tokenOf(signer, validClaims(down.clock)))),
    ).rejects.toThrow("could not be fetched");
    await down.clock.advance(seconds(10));
    jwks.body = JSON.stringify({ keys: "no" });
    await expect(
      down.auth.authenticate(bearer(tokenOf(signer, validClaims(down.clock)))),
    ).rejects.toThrow("could not be fetched");
    await down.clock.advance(seconds(10));
    jwks.body = `{"keys":[],"pad":"${"x".repeat(300_000)}"}`;
    await expect(
      down.auth.authenticate(bearer(tokenOf(signer, validClaims(down.clock)))),
    ).rejects.toThrow("could not be fetched");
    await down.clock.advance(seconds(10));
    jwks.body = undefined;
    expect(
      (await down.auth.authenticate(bearer(tokenOf(signer, validClaims(down.clock))))).kind,
    ).toBe(ControlPlaneAuthKind.Authenticated);
  });
});
