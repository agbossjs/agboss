/**
 * #1518: what a failed Gemini answer says — the status the failover reads, the API's own message cut to a
 * length, and the code of a refused credential — and the one reading of a JSON object every Gemini file shares.
 */
import { describe, expect, it } from "vitest";
import { apiErrorOf, GeminiApiError } from "../../../src/models/gemini/gemini-api.js";
import { isRecord } from "../../../src/models/gemini/gemini-json.js";
import { json } from "./gemini.fixture.js";

const failure = (http: number, status: string, message: string) =>
  json({ error: { code: http, status, message } }, http);

describe("#1518: the error of a failed answer", () => {
  it("a 401 is the credential's, whatever its body says, and says so by its code", async () => {
    const error = await apiErrorOf(new Response("nope", { status: 401 }));

    expect(error).toBeInstanceOf(GeminiApiError);
    expect(error.name).toBe("GeminiApiError");
    expect(error.status).toBe(401);
    expect(error.code).toBe("invalid_api_key");
    expect(error.message).toBe("Gemini API: HTTP 401: the answer carries no error message");
  });

  it("UNAUTHENTICATED is the credential's on any status, and keeps that status", async () => {
    const error = await apiErrorOf(failure(403, "UNAUTHENTICATED", "token expired"));

    expect(error.status).toBe(403);
    expect(error.code).toBe("invalid_api_key");
    expect(error.message).toBe("Gemini API: HTTP 403: token expired");
  });

  it.each([
    "API key not valid. Please pass a valid API key.",
    "reason: API_KEY_INVALID",
    "api KEY NOT VALID",
  ])(
    "AI Studio's 400 for a key it does not know (%s) is the credential's refusal: a 401",
    async (message) => {
      const error = await apiErrorOf(failure(400, "INVALID_ARGUMENT", message));

      expect(error.status).toBe(401);
      expect(error.code).toBe("invalid_api_key");
      expect(error.message).toBe(`Gemini API: HTTP 401: ${message}`);
    },
  );

  it("a key refused with another status keeps it", async () => {
    const error = await apiErrorOf(failure(403, "PERMISSION_DENIED", "API key not valid"));

    expect(error.status).toBe(403);
    expect(error.code).toBe("invalid_api_key");
  });

  it("a request's own refusal is no credential's: its status and no code", async () => {
    const error = await apiErrorOf(failure(400, "INVALID_ARGUMENT", "bad field"));

    expect(error.status).toBe(400);
    expect(error.code).toBeUndefined();
  });

  it.each([
    ["a body that is no JSON", new Response("<html>", { status: 502 })],
    ["a JSON that is no object", new Response("[1]", { status: 502 })],
    ["an object with no error", json({ ok: false }, 502)],
    ["an error that is no object", json({ error: "boom" }, 502)],
    ["an error that is a list", json({ error: [] }, 502)],
  ])("%s says the answer carries no message, and no code", async (_name, response) => {
    const error = await apiErrorOf(response);

    expect(error.status).toBe(502);
    expect(error.code).toBeUndefined();
    expect(error.message).toBe("Gemini API: HTTP 502: the answer carries no error message");
  });

  it("an error with no message and a status that is no text is no credential's", async () => {
    const error = await apiErrorOf(json({ error: { status: 7, message: 7 } }, 500));

    expect(error.code).toBeUndefined();
    expect(error.message).toBe("Gemini API: HTTP 500: the answer carries no error message");
  });

  it("a long message is cut to 400 characters", async () => {
    const error = await apiErrorOf(failure(400, "INVALID_ARGUMENT", "x".repeat(900)));

    expect(error.message).toBe(`Gemini API: HTTP 400: ${"x".repeat(400)}`);
  });
});

describe("#1518: a JSON object", () => {
  it.each([
    [{}, true],
    [{ a: 1 }, true],
    [null, false],
    [[], false],
    [[{}], false],
    ["text", false],
    [3, false],
    [undefined, false],
    [true, false],
  ])("%j is %s", (value, expected) => {
    expect(isRecord(value)).toBe(expected);
  });
});
