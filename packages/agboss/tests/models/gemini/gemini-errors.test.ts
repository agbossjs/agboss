/**
 * #1518: what a failed Gemini call is — retried as the provider's own failures are, never as its own
 * request's — and what a stream that fails says; stream and complete fail alike (#1298).
 */
import { minutes, seconds } from "../../../src/units/index.js";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { isFailoverError } from "../../../src/models/failover-error.js";
import { GeminiApiError } from "../../../src/models/gemini/gemini-api.js";
import { GeminiResponseError } from "../../../src/models/gemini/gemini-response.js";
import { partialSpendOf } from "../../../src/models/transport/stream-partial.js";
import { InstantClock } from "../time.js";
import { ENV, answer, gatewayOn, json, scripted, settingsOf, sse } from "./gemini.fixture.js";

const chatOn = (provider: string, send: typeof fetch, clock?: InstantClock) =>
  gatewayOn(send, clock).chatModel({
    user: { kind: "agent", agent: "scout" },
    settings: settingsOf(provider),
  });

const failure = (status: number, code: string, message: string) =>
  json({ error: { code: status, status: code, message } }, status);

const thrownBy = async (work: Promise<unknown>): Promise<unknown> =>
  work.catch((error: unknown) => error);

describe("#1518: a failed call", () => {
  it("a 429 is retried under the provider's retry policy, then answered", async () => {
    const stub = scripted([
      failure(429, "RESOURCE_EXHAUSTED", "quota"),
      failure(503, "UNAVAILABLE", "overloaded"),
      json(answer([{ text: "third time" }])),
    ]);

    const message = await chatOn(
      "retrying-provider",
      stub.fetch,
      new InstantClock(seconds(30), minutes(5)),
    ).invoke([new HumanMessage("x")]);

    expect(message.text).toBe("third time");
    expect(stub.seen).toHaveLength(3);
  });

  it("a 400 is the request's own: not retried, and it says the API's message", async () => {
    const stub = scripted([
      failure(400, "INVALID_ARGUMENT", "Request contains an invalid argument."),
    ]);

    const error = await thrownBy(
      chatOn("retrying-provider", stub.fetch, new InstantClock(seconds(30), minutes(5))).invoke([
        new HumanMessage("x"),
      ]),
    );

    expect(stub.seen).toHaveLength(1);
    expect(error).toBeInstanceOf(GeminiApiError);
    expect((error as GeminiApiError).status).toBe(400);
    expect((error as Error).message).toBe(
      "Gemini API: HTTP 400: Request contains an invalid argument.",
    );
    expect(isFailoverError(error, undefined)).toBe(false);
  });

  it.each([
    [401, "UNAUTHENTICATED", "invalid key", true],
    [429, "RESOURCE_EXHAUSTED", "quota", true],
    [503, "UNAVAILABLE", "load", true],
    [400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.", true],
    [400, "INVALID_ARGUMENT", "bad field", false],
    [403, "PERMISSION_DENIED", "no access", false],
  ])("a %i %s (%s) goes to the fallback: %s", async (status, code, message, failover) => {
    const stub = scripted([failure(status, code, message)]);

    const error = await thrownBy(
      chatOn("studio-provider", stub.fetch).invoke([new HumanMessage("x")]),
    );

    expect(isFailoverError(error, undefined)).toBe(failover);
  });

  it("an error body that is no error says so, and the message is cut", async () => {
    const stub = scripted([new Response("<html>bad gateway</html>", { status: 400 })]);
    const long = scripted([failure(400, "INVALID_ARGUMENT", "x".repeat(900))]);

    expect(
      (
        (await thrownBy(
          chatOn("studio-provider", stub.fetch as never).invoke([new HumanMessage("x")]),
        )) as Error
      ).message,
    ).toBe("Gemini API: HTTP 400: the answer carries no error message");
    expect(
      (
        (await thrownBy(
          chatOn("studio-provider", long.fetch as never).invoke([new HumanMessage("x")]),
        )) as Error
      ).message,
    ).toHaveLength("Gemini API: HTTP 400: ".length + 400);
  });

  it("an answer that is no generateContent response fails with the field, never the body", async () => {
    const stub = scripted([json({ candidates: "SECRET-BODY-TEXT" })]);
    const notJson = scripted([
      new Response("SECRET-BODY-TEXT", { headers: { "content-type": "application/json" } }),
    ]);

    const wrong = await thrownBy(
      chatOn("studio-provider", stub.fetch).invoke([new HumanMessage("x")]),
    );
    const none = await thrownBy(
      chatOn("studio-provider", notJson.fetch).invoke([new HumanMessage("x")]),
    );

    expect(wrong).toBeInstanceOf(GeminiResponseError);
    expect((wrong as Error).message).toBe(
      "Gemini API: the answer is not a generateContent response (candidates)",
    );
    expect((none as Error).message).toBe(
      "Gemini API: the answer is not a generateContent response (body)",
    );
  });

  it("a model name that is a path is refused before anything is sent", async () => {
    const stub = scripted([json(answer([{ text: "x" }]))]);
    const model = gatewayOn(stub.fetch).chatModel({
      user: { kind: "agent", agent: "scout" },
      settings: settingsOf("studio-provider", { model: "gemini-2.5-flash/../../x" }),
    });

    await expect(model.invoke([new HumanMessage("x")])).rejects.toThrow("is not a model id");
    expect(stub.seen).toHaveLength(0);
  });

  it("the API key is the one the environment holds, sent as x-goog-api-key", async () => {
    const stub = scripted([json(answer([{ text: "x" }]))]);
    const model = gatewayOn(stub.fetch, undefined, {
      ...ENV,
      GEMINI_API_KEY: "k",
    }).chatModel({
      user: { kind: "agent", agent: "scout" },
      settings: settingsOf("studio-provider"),
    });

    await model.invoke([new HumanMessage("x")]);

    expect(stub.seen[0]?.headers["x-goog-api-key"]).toBe("k");
  });
});

describe("#1518: a stream that fails", () => {
  it("an error event after content is the call's failure, with what the call had used", async () => {
    const stub = scripted([
      sse([
        {
          candidates: [{ content: { parts: [{ text: "part" }] } }],
          usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 1 },
        },
        { error: { code: 503, status: "UNAVAILABLE", message: "went away" } },
      ]),
    ]);

    const error = await thrownBy(
      (async () => {
        for await (const _chunk of await chatOn("studio-provider", stub.fetch).stream([
          new HumanMessage("x"),
        ])) {
          // read to the end
        }
      })(),
    );

    expect(error).toBeInstanceOf(GeminiApiError);
    expect((error as GeminiApiError).status).toBe(503);
    expect(partialSpendOf(error)?.usage).toMatchObject({ inputTokens: 8, outputTokens: 1 });
  });

  it("an error event before any content fails the attempt, which the retry policy asks again", async () => {
    const stub = scripted([
      sse([{ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota" } }]),
      sse([{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }]),
    ]);

    let text = "";
    for await (const chunk of await chatOn(
      "retrying-provider",
      stub.fetch,
      new InstantClock(seconds(30), minutes(5)),
    ).stream([new HumanMessage("x")]))
      text += chunk.text;

    expect(text).toBe("ok");
    expect(stub.seen).toHaveLength(2);
  });

  it("a stream that ends without saying why is a failed call, never a short answer", async () => {
    const stub = scripted([sse([{ candidates: [{ content: { parts: [{ text: "cut off" }] } }] }])]);

    const error = await thrownBy(
      (async () => {
        for await (const _chunk of await chatOn("studio-provider", stub.fetch).stream([
          new HumanMessage("x"),
        ])) {
          // read to the end
        }
      })(),
    );

    expect((error as Error).message).toBe("the stream ended before it was complete");
  });

  it("a stream that ends with a finish reason that is no answer fails, with its usage", async () => {
    const stub = scripted([
      sse([
        {
          candidates: [
            { content: { parts: [{ text: "x" }] }, finishReason: "MALFORMED_FUNCTION_CALL" },
          ],
          usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 2 },
        },
      ]),
    ]);

    const error = await thrownBy(
      (async () => {
        for await (const _chunk of await chatOn("studio-provider", stub.fetch).stream([
          new HumanMessage("x"),
        ])) {
          // read to the end
        }
      })(),
    );

    expect((error as Error).message).toBe(
      "Gemini API: the answer ended with finishReason MALFORMED_FUNCTION_CALL",
    );
    expect(partialSpendOf(error)?.usage).toMatchObject({ inputTokens: 6, outputTokens: 2 });
  });
});
