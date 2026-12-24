/**
 * #1518 AC2: a service account's token is an RS256 assertion signed with `node:crypto` (its exchange, renewal and
 * single flight are `GcpTokenSource`'s, tested in `tests/cloud/gcp-auth.test.ts`); a malformed key fails with a
 * message that holds none of it.
 */
import { verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { serviceAccountOf } from "../../../src/models/gemini/vertex-credentials.js";
import {
  CLOUD_PLATFORM_SCOPE,
  DEFAULT_TOKEN_URL,
  signedAssertion,
} from "../../../src/models/gemini/vertex-jwt-auth.js";
import { PUBLIC_KEY, TEST_CLIENT_EMAIL, TOKEN_URL, serviceAccountJson } from "./gemini.fixture.js";

const decode = (part: string | undefined): Record<string, unknown> =>
  JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")) as Record<string, unknown>;

describe("#1518 AC2: signs an RS256 JWT", () => {
  it("the scope and the default endpoint are Google's", () => {
    expect(CLOUD_PLATFORM_SCOPE).toBe("https://www.googleapis.com/auth/cloud-platform");
    expect(DEFAULT_TOKEN_URL).toBe("https://oauth2.googleapis.com/token");
  });

  it("the assertion is an RS256 JWT of the account, for the cloud-platform scope, valid for an hour", async () => {
    const issued = 1_900_000_000;
    const account = serviceAccountOf(serviceAccountJson());

    const assertion = signedAssertion(account, TOKEN_URL, issued, CLOUD_PLATFORM_SCOPE);

    const [header, claims, signature] = assertion.split(".");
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
  });

  it("an assertion of a key without an id has no kid", () => {
    const account = serviceAccountOf(serviceAccountJson({ private_key_id: undefined }));

    const [header] = signedAssertion(account, TOKEN_URL, 1_000, CLOUD_PLATFORM_SCOPE).split(".");

    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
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
