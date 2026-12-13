/** #1518 AC2: the edges of a token's life and the exact words of a refused exchange. */
import { describe, expect, it } from "vitest";
import { milliseconds } from "../time.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { GeminiApiError } from "../../../src/models/gemini/gemini-api.js";
import { serviceAccountOf } from "../../../src/models/gemini/vertex-credentials.js";
import {
  CLOUD_PLATFORM_SCOPE,
  DEFAULT_TOKEN_URL,
  VertexTokenSource,
} from "../../../src/models/gemini/vertex-jwt-auth.js";
import {
  TOKEN_URL,
  json,
  scripted,
  serviceAccountJson,
  token,
  type Scripted,
} from "./gemini.fixture.js";

const sourceOf = (script: readonly Scripted[]) => {
  const stub = scripted(script);
  const clock = new VirtualClock();
  const source = new VertexTokenSource(serviceAccountOf(serviceAccountJson()), {
    tokenUrl: TOKEN_URL,
    fetch: stub.fetch,
    clock,
  });
  return { stub, source, clock };
};

const failureOf = async (work: Promise<unknown>): Promise<Error> => {
  try {
    await work;
  } catch (error) {
    return error as Error;
  }
  throw new Error("the work did not fail");
};

describe("#1518: what is fixed", () => {
  it("the scope and the default endpoint are Google's", () => {
    expect(CLOUD_PLATFORM_SCOPE).toBe("https://www.googleapis.com/auth/cloud-platform");
    expect(DEFAULT_TOKEN_URL).toBe("https://oauth2.googleapis.com/token");
  });

  it("an exchange is a form POST to the endpoint", async () => {
    const { stub, source } = sourceOf([token("a")]);

    await source.token();

    expect(stub.seen[0]).toMatchObject({
      method: "POST",
      url: TOKEN_URL,
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
  });
});

describe("#1518: when a token is renewed", () => {
  it("at exactly five minutes left it is renewed; a millisecond more and it is kept", async () => {
    const { stub, source, clock } = sourceOf([token("a", 3600), token("b", 3600)]);
    await source.token();

    await clock.advance(milliseconds(55 * 60 * 1000 - 1));
    expect(await source.token()).toBe("a");
    expect(stub.seen).toHaveLength(1);

    await clock.advance(milliseconds(1));
    expect(await source.token()).toBe("b");
    expect(stub.seen).toHaveLength(2);
  });

  it("a failed renewal serves the token in hand while it has a millisecond left, and not when it has none", async () => {
    const { source, clock } = sourceOf([token("a", 3600), json({}, 503), json({}, 503)]);
    await source.token();

    await clock.advance(milliseconds(3600 * 1000 - 1));
    expect(await source.token()).toBe("a");

    await clock.advance(milliseconds(1));
    await expect(source.token()).rejects.toBeInstanceOf(GeminiApiError);
  });
});

describe("#1518: a refused exchange", () => {
  it("says the status, the OAuth2 error and its description, cut to 200 characters", async () => {
    const { source } = sourceOf([
      json({ error: "invalid_grant", error_description: "d".repeat(500) }, 400),
    ]);

    const error = await failureOf(source.token());

    expect(error).toBeInstanceOf(GeminiApiError);
    expect(error.message).toBe(
      `Gemini API: HTTP 400: token exchange refused (invalid_grant: ${"d".repeat(200)})`,
    );
  });

  it("with no description says the error alone", async () => {
    const { source } = sourceOf([json({ error: "invalid_client" }, 401)]);

    expect((await failureOf(source.token())).message).toBe(
      "Gemini API: HTTP 401: token exchange refused (invalid_client)",
    );
  });

  it.each([
    ["an error that is no text", json({ error: 5 }, 400)],
    ["no error", json({ message: "x" }, 400)],
    ["a body that is no JSON", new Response("<html>", { status: 502 })],
    ["a body that is no object", json("x", 400)],
    ["a body that is a list", json([], 400)],
  ])("%s says no error code", async (_name, response) => {
    const { source } = sourceOf([response]);

    const message = (await failureOf(source.token())).message;

    expect(message).toMatch(/^Gemini API: HTTP \d+: token exchange refused \(no error code\)$/);
  });

  it("a description that is no text is left out", async () => {
    const { source } = sourceOf([json({ error: "x", error_description: 5 }, 400)]);

    expect((await failureOf(source.token())).message).toBe(
      "Gemini API: HTTP 400: token exchange refused (x)",
    );
  });
});

describe("#1518: an answer that is no token", () => {
  it.each([
    ["no access_token", { expires_in: 3600 }, "the token endpoint answered no access_token"],
    [
      "an empty access_token",
      { access_token: "", expires_in: 3600 },
      "the token endpoint answered no access_token",
    ],
    [
      "an access_token that is no text",
      { access_token: 5, expires_in: 3600 },
      "the token endpoint answered no access_token",
    ],
    ["no expires_in", { access_token: "x" }, "the token endpoint answered no usable expires_in"],
    [
      "a zero expires_in",
      { access_token: "x", expires_in: 0 },
      "the token endpoint answered no usable expires_in",
    ],
    [
      "a negative expires_in",
      { access_token: "x", expires_in: -5 },
      "the token endpoint answered no usable expires_in",
    ],
    [
      "a text expires_in",
      { access_token: "x", expires_in: "3600" },
      "the token endpoint answered no usable expires_in",
    ],
  ])("%s is a 502 that says so", async (_name, body, message) => {
    const { source } = sourceOf([json(body)]);

    const error = await failureOf(source.token());

    expect(error).toBeInstanceOf(GeminiApiError);
    expect((error as GeminiApiError).status).toBe(502);
    expect(error.message).toBe(`Gemini API: HTTP 502: ${message}`);
  });

  it("a lifetime that is no finite number is no lifetime: the token would never be renewed", async () => {
    const { source } = sourceOf([
      new Response('{"access_token":"x","expires_in":1e999}', {
        headers: { "content-type": "application/json" },
      }),
    ]);

    expect((await failureOf(source.token())).message).toBe(
      "Gemini API: HTTP 502: the token endpoint answered no usable expires_in",
    );
  });

  it("a body that is no JSON, or no object, is no token", async () => {
    for (const body of [new Response("nope"), json("x"), json([]), json(null)]) {
      const { source } = sourceOf([body]);

      expect((await failureOf(source.token())).message).toBe(
        "Gemini API: HTTP 502: the token endpoint answered no access_token",
      );
    }
  });
});
