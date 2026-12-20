/**
 * #1518 AC2: a service account's token is an RS256 assertion signed with `node:crypto`, exchanged once for
 * all concurrent callers on the runtime clock, renewed before it expires and when the API refuses it;
 * a malformed key fails with a message that holds none of it.
 */
import { verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../../src/testing/clock.js";
import { GeminiApiError } from "../../../src/models/gemini/gemini-api.js";
import { serviceAccountOf } from "../../../src/models/gemini/vertex-credentials.js";
import {
  CLOUD_PLATFORM_SCOPE,
  VertexTokenSource,
  signedAssertion,
} from "../../../src/models/gemini/vertex-jwt-auth.js";
import {
  PUBLIC_KEY,
  TEST_CLIENT_EMAIL,
  TOKEN_URL,
  json,
  scripted,
  serviceAccountJson,
  token,
  type Scripted,
} from "./gemini.fixture.js";

const decode = (part: string | undefined): Record<string, unknown> =>
  JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")) as Record<string, unknown>;

const sourceOf = (script: readonly Scripted[], clock = new VirtualClock()) => {
  const stub = scripted(script);
  const source = new VertexTokenSource(serviceAccountOf(serviceAccountJson()), {
    tokenUrl: TOKEN_URL,
    fetch: stub.fetch,
    clock,
  });
  return { stub, source, clock };
};

const assertionOf = (raw: string): string => new URLSearchParams(raw).get("assertion") ?? "";

describe("#1618: the scopes a token is asked for", () => {
  const scopeOf = async (scopes: readonly string[] | undefined): Promise<unknown> => {
    const stub = scripted([token("t-1")]);
    const source = new VertexTokenSource(serviceAccountOf(serviceAccountJson()), {
      tokenUrl: TOKEN_URL,
      fetch: stub.fetch,
      clock: new VirtualClock(),
      ...(scopes === undefined ? {} : { scopes }),
    });
    await source.token();
    return decode(assertionOf(stub.seen[0]?.raw ?? "").split(".")[1]).scope;
  };

  it("several scopes are one claim, separated by spaces; none or an empty list is cloud-platform", async () => {
    expect(await scopeOf(["https://a.example/x", "https://b.example/y"])).toBe(
      "https://a.example/x https://b.example/y",
    );
    expect(await scopeOf([])).toBe(CLOUD_PLATFORM_SCOPE);
    expect(await scopeOf(undefined)).toBe(CLOUD_PLATFORM_SCOPE);
  });
});

describe("#1518 AC2: signs RS256 JWT, deduplicates concurrent refresh & fails fast", () => {
  it("the assertion is an RS256 JWT of the account, for the cloud-platform scope, valid for an hour", async () => {
    const { stub, source, clock } = sourceOf([token("t-1")]);

    expect(await source.token()).toBe("t-1");

    const [header, claims, signature] = assertionOf(stub.seen[0]?.raw ?? "").split(".");
    const issued = Math.floor(clock.now().getTime() / 1000);
    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT", kid: "key-1" });
    expect(decode(claims)).toEqual({
      iss: TEST_CLIENT_EMAIL,
      scope: CLOUD_PLATFORM_SCOPE,
      aud: TOKEN_URL,
      iat: issued,
      exp: issued + 3600,
    });
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header ?? ""}.${claims ?? ""}`),
        PUBLIC_KEY,
        Buffer.from(signature ?? "", "base64url"),
      ),
    ).toBe(true);
    expect(stub.seen[0]?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(new URLSearchParams(stub.seen[0]?.raw).get("grant_type")).toBe(
      "urn:ietf:params:oauth:grant-type:jwt-bearer",
    );
  });

  it("an assertion of a key without an id has no kid", () => {
    const account = serviceAccountOf(serviceAccountJson({ private_key_id: undefined }));

    const [header] = signedAssertion(account, TOKEN_URL, 1_000).split(".");

    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
  });

  it("20 concurrent calls on an empty cache make exactly one exchange", async () => {
    const { stub, source } = sourceOf([token("shared")]);

    const tokens = await Promise.all(Array.from({ length: 20 }, () => source.token()));

    expect(new Set(tokens)).toEqual(new Set(["shared"]));
    expect(stub.seen).toHaveLength(1);
  });

  it("a token with more than five minutes left is reused; with less, 20 concurrent calls make one new exchange", async () => {
    const { stub, source, clock } = sourceOf([token("a", 3600), token("b", 3600)]);
    expect(await source.token()).toBe("a");

    await clock.advance("54m");
    expect(await source.token()).toBe("a");
    expect(stub.seen).toHaveLength(1);

    await clock.advance("2m"); // 4 minutes left
    const tokens = await Promise.all(Array.from({ length: 20 }, () => source.token()));

    expect(new Set(tokens)).toEqual(new Set(["b"]));
    expect(stub.seen).toHaveLength(2);
  });

  it("a refresh that fails while the token in hand is still good does not drop the call; once it expired it does", async () => {
    const { source, clock } = sourceOf([token("a", 3600), json({ error: "unavailable" }, 503)]);
    await source.token();

    await clock.advance("57m");
    expect(await source.token()).toBe("a");

    await clock.advance("4m");
    await expect(source.token()).rejects.toBeInstanceOf(GeminiApiError);
  });

  it("a token the API refused is not used again: one exchange follows, however many callers say so", async () => {
    const { stub, source } = sourceOf([token("old"), token("new")]);
    const first = await source.token();

    source.rejected("not-the-cached-one");
    expect(await source.token()).toBe(first);
    source.rejected(first);
    source.rejected(first);
    const tokens = await Promise.all([source.token(), source.token(), source.token()]);

    expect(new Set(tokens)).toEqual(new Set(["new"]));
    expect(stub.seen).toHaveLength(2);
  });

  it("a refused exchange says the OAuth2 error, never the assertion", async () => {
    const { stub, source } = sourceOf([
      json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, 400),
    ]);

    const error = await source.token().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(GeminiApiError);
    expect((error as GeminiApiError).status).toBe(400);
    expect((error as Error).message).toContain("invalid_grant");
    expect((error as Error).message).toContain("Invalid JWT Signature.");
    expect((error as Error).message).not.toContain(assertionOf(stub.seen[0]?.raw ?? ""));
  });

  it.each([
    ["no access_token", { expires_in: 3600 }],
    ["an empty access_token", { access_token: "", expires_in: 3600 }],
    ["no expires_in", { access_token: "x" }],
    ["a zero expires_in", { access_token: "x", expires_in: 0 }],
    ["a text expires_in", { access_token: "x", expires_in: "3600" }],
  ])("an exchange answered with %s fails the call", async (_name, body) => {
    const { source } = sourceOf([json(body)]);

    await expect(source.token()).rejects.toBeInstanceOf(GeminiApiError);
  });

  it("a failed exchange is not kept: the next call asks again", async () => {
    const { stub, source } = sourceOf([json({}, 500), token("fine")]);

    await expect(source.token()).rejects.toBeInstanceOf(GeminiApiError);

    expect(await source.token()).toBe("fine");
    expect(stub.seen).toHaveLength(2);
  });
});

describe("#1518 AC2: a malformed service-account key fails fast, redacted", () => {
  const MARKER = "SECRET-MARKER-9f3a";
  const messageOf = (text: string): string => {
    try {
      serviceAccountOf(text);
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  };

  it.each([
    ["JSON that is none", `{"client_email": "${MARKER}"`, "the secret is not JSON"],
    ["a JSON array", `["${MARKER}"]`, "the secret is not a JSON object"],
    ["no client_email", JSON.stringify({ private_key: MARKER }), "client_email is missing"],
    ["no private_key", JSON.stringify({ client_email: MARKER }), "private_key is missing"],
    [
      "a private_key that is no PEM",
      JSON.stringify({ client_email: "a@b", private_key: MARKER }),
      "private_key is not a PEM private key",
    ],
    [
      "a token_uri that is no text",
      serviceAccountJson({ token_uri: 5 }),
      "token_uri is not a text",
    ],
    [
      "a private_key_id that is no text",
      serviceAccountJson({ private_key_id: 5 }),
      "private_key_id is not a text",
    ],
  ])(
    "%s is refused naming the field, with none of the secret in the message",
    (_name, text, reason) => {
      const message = messageOf(text);

      expect(message).toContain(reason);
      expect(message).toContain("the secret is not shown");
      expect(message).not.toContain(MARKER);
    },
  );

  it("an EC key is refused: only RSA signs RS256", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
      type: "pkcs8",
      format: "pem",
    });

    expect(messageOf(serviceAccountJson({ private_key: ec.toString() }))).toContain(
      "private_key is not an RSA key",
    );
  });

  it("a PEM whose RSA key is cut is refused, and a valid one is read with its optional fields", () => {
    const cut = serviceAccountJson().replace(/\\n[A-Za-z0-9+/=]{20}/, "\\nAAAA");

    expect(messageOf(cut)).toContain("private_key is not a PEM private key");
    expect(serviceAccountOf(serviceAccountJson())).toMatchObject({
      clientEmail: TEST_CLIENT_EMAIL,
      keyId: "key-1",
      tokenUri: "https://oauth2.googleapis.com/token",
    });
    expect(
      serviceAccountOf(serviceAccountJson({ private_key_id: undefined, token_uri: undefined })),
    ).toMatchObject({
      keyId: undefined,
      tokenUri: undefined,
    });
  });
});
