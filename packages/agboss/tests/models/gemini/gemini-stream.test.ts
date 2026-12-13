/** #1518: the events of a Gemini stream read from its body: parsed in order, an `{ error }` the call's failure. */
import { describe, expect, it } from "vitest";
import { GeminiApiError } from "../../../src/models/gemini/gemini-api.js";
import type { GeminiResponse } from "../../../src/models/gemini/gemini-response.js";
import { eventsOf } from "../../../src/models/gemini/gemini-stream.js";

const encoder = new TextEncoder();

/** A body of these chunks; `cancelled` says whether the reader let it go. */
function bodyOf(chunks: readonly (string | Uint8Array)[]) {
  const state = { cancelled: false };
  const queue = chunks.map((chunk) => (typeof chunk === "string" ? encoder.encode(chunk) : chunk));
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = queue.shift();
      if (next === undefined) controller.close();
      else controller.enqueue(next);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { body, state };
}

const read = async (chunks: readonly (string | Uint8Array)[]): Promise<GeminiResponse[]> => {
  const out: GeminiResponse[] = [];
  for await (const response of eventsOf(bodyOf(chunks).body)) out.push(response);
  return out;
};

const thrownBy = async (chunks: readonly string[]): Promise<unknown> =>
  read(chunks).then(
    () => undefined,
    (error: unknown) => error,
  );

const event = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const part = (text: string) => ({ candidates: [{ content: { parts: [{ text }] } }] });

describe("#1518: the events of a stream", () => {
  it("each event is a response, in order, whatever the chunks cut", async () => {
    const all = event(part("one")) + event(part("two"));

    const cut = [all.slice(0, 20), all.slice(20, 55), all.slice(55)];

    expect(await read(cut)).toEqual(await read([all]));
    expect((await read([all])).map((r) => r.candidates?.[0]?.content?.parts?.[0]?.text)).toEqual([
      "one",
      "two",
    ]);
  });

  it("a character cut across two chunks is read whole", async () => {
    const bytes = encoder.encode(event(part("héllo")));
    const at = bytes.indexOf(0xc3) + 1;

    const out = await read([bytes.slice(0, at), bytes.slice(at)]);

    expect(out[0]?.candidates?.[0]?.content?.parts?.[0]?.text).toBe("héllo");
  });

  it("the last event of a body that ends with no blank line is read, and so is the last held byte", async () => {
    const out = await read([`data: ${JSON.stringify(part("last"))}`]);

    expect(out).toHaveLength(1);
    expect(await read([event(part("a")), `data: ${JSON.stringify(part("b"))}`])).toHaveLength(2);
  });

  it("a comment, an event with no data and a data that is no JSON say nothing", async () => {
    const out = await read([
      ": keep-alive\n\n",
      "event: ping\n\n",
      "data: not json\n\n",
      event(part("x")),
    ]);

    expect(out).toHaveLength(1);
  });

  it("a body with no event is no response", async () => {
    expect(await read([])).toEqual([]);
  });

  it("an event that is no response fails the call", async () => {
    expect(await thrownBy([event({ candidates: "x" })])).toMatchObject({
      message: "Gemini API: the answer is not a generateContent response (candidates)",
    });
  });
});

describe("#1518: an { error } event", () => {
  const errorOf = async (error: unknown): Promise<GeminiApiError> => {
    const thrown = await thrownBy([event(part("before")), event({ error })]);
    expect(thrown).toBeInstanceOf(GeminiApiError);
    return thrown as GeminiApiError;
  };

  it.each([
    ["INVALID_ARGUMENT", 400],
    ["UNAUTHENTICATED", 401],
    ["PERMISSION_DENIED", 403],
    ["NOT_FOUND", 404],
    ["RESOURCE_EXHAUSTED", 429],
    ["INTERNAL", 500],
    ["UNAVAILABLE", 503],
    ["DEADLINE_EXCEEDED", 504],
  ])("a status word %s with no code is HTTP %i", async (word, http) => {
    const error = await errorOf({ status: word, message: "m" });

    expect(error.status).toBe(http);
    expect(error.message).toBe(`Gemini API: HTTP ${String(http)}: m`);
  });

  it("a whole number code is the status, over the word", async () => {
    expect((await errorOf({ code: 418, status: "UNAVAILABLE", message: "m" })).status).toBe(418);
  });

  it.each([
    ["a code that is no number", { code: "429", status: "UNAVAILABLE" }, 503],
    ["a code that is no whole number", { code: 429.5, status: "UNAVAILABLE" }, 503],
    ["a word that is none known", { status: "WHATEVER" }, 500],
    ["a word that is no text", { status: 7 }, 500],
    ["no word and no code", {}, 500],
    ["a word that names an object's own property", { status: "constructor" }, 500],
  ])("%s falls back to the word, or to 500", async (_name, error, http) => {
    expect((await errorOf(error)).status).toBe(http);
  });

  it("a 401 says the credential was refused, any other status says nothing", async () => {
    expect((await errorOf({ code: 401, message: "m" })).code).toBe("invalid_api_key");
    expect((await errorOf({ code: 403, message: "m" })).code).toBeUndefined();
    expect((await errorOf({ code: 429, message: "m" })).code).toBeUndefined();
  });

  it("a message is the API's, cut to 400 characters; none says the stream failed", async () => {
    expect((await errorOf({ code: 500, message: "y".repeat(900) })).message).toBe(
      `Gemini API: HTTP 500: ${"y".repeat(400)}`,
    );
    expect((await errorOf({ code: 500 })).message).toBe("Gemini API: HTTP 500: the stream failed");
    expect((await errorOf({ code: 500, message: 5 })).message).toBe(
      "Gemini API: HTTP 500: the stream failed",
    );
  });

  it("an error that is no object is no error event", async () => {
    const out = await read([event({ error: "boom", candidates: [] })]);

    expect(out).toHaveLength(1);
  });
});

describe("#1518: a reader that stops", () => {
  it("lets the body go: it is cancelled", async () => {
    const { body, state } = bodyOf([event(part("a")), event(part("b"))]);

    for await (const _response of eventsOf(body)) break;

    expect(state.cancelled).toBe(true);
  });
});
