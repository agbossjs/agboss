/**
 * #1518 AC2: the service-account key read from its secret — each refusal is the exact words that name the
 * field and show none of the secret.
 */
import { describe, expect, it } from "vitest";
import { serviceAccountOf } from "../../../src/models/gemini/vertex-credentials.js";
import { PRIVATE_PEM, serviceAccountJson } from "./gemini.fixture.js";

const refusal = (reason: string): string =>
  `VertexGeminiDriver credentials: ${reason} (the secret is not shown)`;

const messageOf = (text: string): string => {
  try {
    serviceAccountOf(text);
  } catch (error) {
    return (error as Error).message;
  }
  return "no refusal";
};

describe("#1518: the words of a refused service-account key", () => {
  it.each([
    ["not JSON", "{nope", refusal("the secret is not JSON")],
    ["null", "null", refusal("the secret is not a JSON object")],
    ["a list", "[]", refusal("the secret is not a JSON object")],
    ["a text", '"key"', refusal("the secret is not a JSON object")],
    [
      "an empty client_email",
      serviceAccountJson({ client_email: "" }),
      refusal("client_email is missing or not a text"),
    ],
    [
      "a client_email that is no text",
      serviceAccountJson({ client_email: 5 }),
      refusal("client_email is missing or not a text"),
    ],
    [
      "an empty private_key",
      serviceAccountJson({ private_key: "" }),
      refusal("private_key is missing or not a text"),
    ],
    [
      "a private_key that is no text",
      serviceAccountJson({ private_key: {} }),
      refusal("private_key is missing or not a text"),
    ],
    [
      "a private_key that is no PEM",
      serviceAccountJson({ private_key: "not a key" }),
      refusal("private_key is not a PEM private key"),
    ],
    [
      "an empty token_uri",
      serviceAccountJson({ token_uri: "" }),
      refusal("token_uri is not a text"),
    ],
    [
      "a token_uri that is no text",
      serviceAccountJson({ token_uri: 1 }),
      refusal("token_uri is not a text"),
    ],
    [
      "an empty private_key_id",
      serviceAccountJson({ private_key_id: "" }),
      refusal("private_key_id is not a text"),
    ],
    [
      "a private_key_id that is no text",
      serviceAccountJson({ private_key_id: false }),
      refusal("private_key_id is not a text"),
    ],
  ])("%s", (_name, text, message) => {
    expect(messageOf(text)).toBe(message);
  });

  it("a key with only the fields it needs is read, its optional ones absent", () => {
    const account = serviceAccountOf(
      JSON.stringify({ client_email: "a@b.c", private_key: PRIVATE_PEM }),
    );

    expect(account).toMatchObject({
      clientEmail: "a@b.c",
      keyId: undefined,
      tokenUri: undefined,
    });
    expect(account.privateKey.asymmetricKeyType).toBe("rsa");
  });
});
