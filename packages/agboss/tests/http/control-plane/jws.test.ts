/**
 * #1626: the compact JWS the OIDC authenticator reads — what is a token, what a key may verify, and a signature that is
 * the algorithm's own and nothing else's.
 */
import { generateKeyPairSync, sign, constants } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  isKeyFor,
  isSignedBy,
  MAX_TOKEN_LENGTH,
  parseJwt,
} from "../../../src/http/control-plane/jws.js";
import { forgedToken, signerOf, tokenOf } from "./jwt-fixture.js";

const b64 = (value: unknown): string =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const claims = { sub: "a" };

describe("#1626: parseJwt", () => {
  const signer = signerOf("ES256", "k");
  const good = tokenOf(signer, claims);

  it("takes a compact JWS apart", () => {
    const jwt = parseJwt(good);
    expect(jwt?.algorithm).toBe("ES256");
    expect(jwt?.claims).toEqual(claims);
    expect(jwt?.header).toMatchObject({ alg: "ES256", kid: "k" });
    const [head, body] = good.split(".") as [string, string];
    expect(jwt?.signed.toString("utf8")).toBe(`${head}.${body}`);
    expect(jwt?.signature).toHaveLength(64);
  });

  it("refuses what is not three base64url parts", () => {
    const [head, body, tail] = good.split(".") as [string, string, string];
    for (const token of [
      "",
      ".",
      "..",
      `${head}.${body}`,
      `${head}.${body}.${tail}.${tail}`,
      `${head}.${body}.`,
      `.${body}.${tail}`,
      `${head}..${tail}`,
      `${head}.${body}.${tail}=`,
      `${head}.${body}.${tail}+`,
      `${head}.${body}.${tail}/`,
      `${head}.${body}.${tail} `,
      `${head}.${body}.${tail}!`,
      `${head}.${body}!.${tail}`,
      `${head}!.${body}.${tail}`,
      `!${head}.${body}.${tail}`,
    ])
      expect(parseJwt(token)).toBeUndefined();
  });

  it("refuses a header or a payload that is no JSON object", () => {
    const [head, body, tail] = good.split(".") as [string, string, string];
    for (const bad of [b64("not json"), b64("[1]"), b64("null"), b64("7"), b64('"s"'), b64("")]) {
      expect(parseJwt(`${bad}.${body}.${tail}`)).toBeUndefined();
      expect(parseJwt(`${head}.${bad}.${tail}`)).toBeUndefined();
    }
  });

  it("refuses an algorithm that is not in the table, whatever its type, and a critical header", () => {
    const tail = "AAAA";
    for (const header of [
      { alg: "none" },
      { alg: "HS256" },
      { alg: "HS512" },
      { alg: "RS257" },
      { alg: "toString" },
      { alg: "__proto__" },
      { alg: 7 },
      { alg: ["ES256"] },
      { alg: { toString: "ES256" } },
      { alg: null },
      {},
      { alg: "ES256", crit: ["x"] },
      { alg: "ES256", crit: [] },
    ])
      expect(parseJwt(`${b64(header)}.${b64(claims)}.${tail}`)).toBeUndefined();
    expect(parseJwt(forgedToken("none", claims))).toBeUndefined();
    expect(parseJwt(`${b64({ alg: "ES256" })}.${b64(claims)}.${tail}`)?.algorithm).toBe("ES256");
  });

  it("reads a token of 16 KB and refuses one byte more", () => {
    const head = b64({ alg: "ES256" });
    const make = (length: number): string => {
      const empty = `${head}.${b64({ p: "" })}.AAAA`;
      // base64url of {"p":"…"}: 3 bytes in 4 characters; pad the value until the token is `length` long
      let filler = 0;
      for (;;) {
        const token = `${head}.${b64({ p: "x".repeat(filler) })}.AAAA`;
        if (token.length >= length || filler > length)
          return token.length === length ? token : empty;
        filler += 1;
      }
    };
    const at = make(MAX_TOKEN_LENGTH);
    const over = make(MAX_TOKEN_LENGTH + 1);
    expect([at.length, over.length]).toEqual([MAX_TOKEN_LENGTH, MAX_TOKEN_LENGTH + 1]);
    expect(parseJwt(at)).toBeDefined();
    expect(parseJwt(over)).toBeUndefined();
  });
});

describe("#1626: isKeyFor", () => {
  const key = (extra: object) => ({ kty: "EC", crv: "P-256", ...extra });

  it("fits the key's type and curve to the algorithm", () => {
    expect(isKeyFor(key({}), "ES256")).toBe(true);
    expect(isKeyFor(key({ crv: "P-384" }), "ES256")).toBe(false);
    expect(isKeyFor(key({ crv: "P-384" }), "ES384")).toBe(true);
    expect(isKeyFor(key({ kty: "RSA" }), "ES256")).toBe(false);
    expect(isKeyFor({ kty: "RSA" }, "RS256")).toBe(true);
    expect(isKeyFor({ kty: "RSA", crv: "P-256" }, "PS256")).toBe(true);
    expect(isKeyFor({ kty: "EC", crv: "P-256" }, "RS256")).toBe(false);
    expect(isKeyFor({ kty: "OKP", crv: "Ed25519" }, "EdDSA")).toBe(true);
    expect(isKeyFor({ kty: "OKP", crv: "Ed448" }, "EdDSA")).toBe(false);
    expect(isKeyFor({ kty: "OKP" }, "EdDSA")).toBe(false);
    expect(isKeyFor({ kty: "oct" }, "HS256")).toBe(false);
    expect(isKeyFor({ kty: "RSA" }, "none")).toBe(false);
  });

  it("takes a key for signatures only, naming no other algorithm", () => {
    expect(isKeyFor(key({ use: "sig" }), "ES256")).toBe(true);
    expect(isKeyFor(key({ use: "enc" }), "ES256")).toBe(false);
    expect(isKeyFor(key({}), "ES256")).toBe(true);
    expect(isKeyFor(key({ alg: "ES256" }), "ES256")).toBe(true);
    expect(isKeyFor(key({ alg: "ES384" }), "ES256")).toBe(false);
  });
});

describe("#1626: isSignedBy", () => {
  it("verifies each algorithm's own signature, with the key's JWK", () => {
    for (const alg of ["RS256", "RS384", "RS512", "PS256", "ES256", "ES384", "EdDSA"]) {
      const signer = signerOf(alg, "k");
      const jwt = parseJwt(tokenOf(signer, claims));
      expect(jwt && isSignedBy(jwt, signer.jwk)).toBe(true);
      const other = signerOf(alg, "k");
      expect(jwt && isSignedBy(jwt, other.jwk)).toBe(false);
    }
  });

  it("is false for a signature of the right key over other bytes", () => {
    const signer = signerOf("ES256", "k");
    const jwt = parseJwt(tokenOf(signer, claims));
    const [head] = tokenOf(signer, claims).split(".") as [string];
    const body = b64({ sub: "evil" });
    const [, , tail] = tokenOf(signer, claims).split(".") as [string, string, string];
    const moved = parseJwt(`${head}.${body}.${tail}`);
    expect(jwt && isSignedBy(jwt, signer.jwk)).toBe(true);
    expect(moved && isSignedBy(moved, signer.jwk)).toBe(false);
  });

  it("refuses a PSS signature with a salt that is not the digest's length", () => {
    const signer = signerOf("PS256", "k");
    const head = b64({ alg: "PS256" });
    const body = b64(claims);
    const data = Buffer.from(`${head}.${body}`);
    const signed = (saltLength: number) =>
      parseJwt(
        `${head}.${body}.${sign("sha256", data, { key: signer.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength }).toString("base64url")}`,
      );
    expect(isSignedBy(signed(32) as never, signer.jwk)).toBe(true);
    expect(isSignedBy(signed(20) as never, signer.jwk)).toBe(false);
    expect(isSignedBy(signed(64) as never, signer.jwk)).toBe(false);
  });

  it("is false for a key of another type than the algorithm's, a private key, a weak key, a malformed one", () => {
    const es = signerOf("ES256", "k");
    const rsa = signerOf("RS256", "k");
    const jwt = parseJwt(tokenOf(es, claims));
    expect(jwt && isSignedBy(jwt, rsa.jwk)).toBe(false);
    const priv = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const privateJwk = priv.privateKey.export({ format: "jwk" });
    const own = parseJwt(
      tokenOf({ ...es, privateKey: priv.privateKey, jwk: privateJwk as never }, claims),
    );
    expect(own && isSignedBy(own, privateJwk)).toBe(false);
    expect(own && isSignedBy(own, { ...privateJwk, d: undefined })).toBe(false);
    const weak = generateKeyPairSync("rsa", { modulusLength: 1024 });
    const weakJwt = parseJwt(
      tokenOf(
        {
          alg: "RS256",
          kid: "w",
          privateKey: weak.privateKey,
          jwk: weak.publicKey.export({ format: "jwk" }) as never,
        },
        claims,
      ),
    );
    expect(weakJwt && isSignedBy(weakJwt, weak.publicKey.export({ format: "jwk" }))).toBe(false);
    expect(jwt && isSignedBy(jwt, { kty: "EC", crv: "P-256", x: "AA", y: "AA" })).toBe(false);
    expect(jwt && isSignedBy(jwt, {})).toBe(false);
  });

  it("is false for an algorithm outside the table", () => {
    const signer = signerOf("ES256", "k");
    const jwt = parseJwt(tokenOf(signer, claims));
    expect(jwt && isSignedBy({ ...jwt, algorithm: "HS256" }, signer.jwk)).toBe(false);
  });
});
