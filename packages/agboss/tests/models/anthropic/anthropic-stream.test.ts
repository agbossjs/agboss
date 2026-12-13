import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { AIMessageChunk, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { describe, expect, it } from "vitest";
import { partialUsageRecordOf } from "../../../src/finops/partial-usage.js";
import { recordUsage } from "../../../src/finops/usage.js";
import { EventScanner } from "../../../src/models/calls/event-stream.js";
import { releasedAtBodyEnd, tokensIn } from "../../../src/models/calls/response-usage.js";
import { resilientFetch } from "../../../src/models/resilient-fetch.js";
import { RetryPolicy } from "../../../src/models/retry-policy.js";
import { ModelFailure } from "../../../src/models/model-failure.js";
import { ms } from "../../../src/units/index.js";
import { partialSpendOf } from "../../../src/models/transport/stream-partial.js";
import { EventStreamError } from "../../../src/models/calls/event-stream-guard.js";
import { AnthropicError } from "../../../src/models/anthropic/anthropic-errors.js";
import { servedModelOf } from "../../../src/run/snapshot-guard.js";
import {
  END,
  MODEL,
  PRICE,
  SNAPSHOT,
  START,
  apiError,
  chatOn,
  fakeConnection,
  stream,
  textEvents,
  thinkingEvents,
  toolEvents,
  usageOf,
} from "./anthropic.fixture.js";

/** A handler that asks for a streamed call, as the run's stream handler does. */
class Asker extends BaseCallbackHandler {
  name = "asker";
  readonly lc_prefer_streaming = true;
  readonly tokens: string[] = [];
  override handleLLMNewToken(token: string): void {
    this.tokens.push(token);
  }
}

const ask = async (
  events: readonly object[],
  messages: BaseMessage[] = [new HumanMessage("hi")],
) => {
  const { connection, sent } = fakeConnection([stream(events)]);
  const asker = new Asker();
  const answer = await chatOn(connection).invoke(messages, { callbacks: [asker] });
  return { answer, sent, tokens: asker.tokens };
};

describe("#1517: a streamed call", () => {
  it("streams text as it comes and ends with the usage and the model that served it, once", async () => {
    const { answer, sent, tokens } = await ask([START(), ...textEvents("Hel", "lo"), ...END()]);

    expect(sent[0]?.body.stream).toBe(true);
    expect(tokens).toEqual(["Hel", "lo"]);
    expect(answer.content).toBe("Hello");
    // input 10 from message_start, output 7 from message_delta (cumulative)
    expect(answer.usage_metadata).toMatchObject({
      input_tokens: 10,
      output_tokens: 7,
      total_tokens: 17,
    });
    expect(answer.response_metadata).toMatchObject({
      model_name: SNAPSHOT,
      model: SNAPSHOT,
      finish_reason: "stop",
      stop_reason: "end_turn",
      id: "msg_1",
    });
    expect(servedModelOf(answer.response_metadata)).toBe(SNAPSHOT);
  });

  it("streams tool calls from the pieces of their JSON, several in one move", async () => {
    const { answer } = await ask([
      START(),
      ...textEvents("on it"),
      ...toolEvents(1, "tu_1", "lookup", '{"q"', ':"a"}'),
      ...toolEvents(2, "tu_2", "other"),
      ...END("tool_use"),
    ]);

    expect(answer.tool_calls).toEqual([
      { id: "tu_1", name: "lookup", args: { q: "a" }, type: "tool_call" },
      { id: "tu_2", name: "other", args: {}, type: "tool_call" },
    ]);
    expect(answer.content).toBe("on it");
    expect(answer.response_metadata.finish_reason).toBe("tool_calls");
  });

  it("keeps thinking with its signature, and the answer after it as blocks", async () => {
    const { answer, tokens } = await ask([
      START(),
      ...thinkingEvents(0, "let me think", "SIG=="),
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "redacted_thinking", data: "ENC" },
      },
      { type: "content_block_stop", index: 1 },
      ...textEvents("done").map((event) => ({ ...event, index: 2 })),
      ...END(),
    ]);

    expect(answer.content).toEqual([
      { type: "thinking", thinking: "let me think", signature: "SIG==", index: 0 },
      { type: "redacted_thinking", data: "ENC", index: 1 },
      { type: "text", text: "done", index: 2 },
    ]);
    expect(answer.text).toBe("done");
    expect(tokens).toEqual(["done"]);
  });

  it("ignores pings and the events it does not know, and unreadable lines", async () => {
    const { connection } = fakeConnection([
      new Response(
        [
          ": keep-alive",
          `data: ${JSON.stringify(START())}`,
          "data: not json",
          `data: ${JSON.stringify({ type: "ping" })}`,
          `data: ${JSON.stringify({ type: "something_new", x: 1 })}`,
          `data: ${JSON.stringify("text")}`,
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "new_delta" } })}`,
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: "x" })}`,
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: "x" })}`,
          ...[...textEvents("ok"), ...END()].map((event) => `data: ${JSON.stringify(event)}`),
        ].join("\n\n") + "\n\n",
        { headers: { "content-type": "text/event-stream" } },
      ),
    ]);

    const answer = await chatOn(connection).invoke([new HumanMessage("hi")], {
      callbacks: [new Asker()],
    });

    expect(answer.content).toBe("ok");
  });

  it("takes the last event of a body that ends without its blank line", async () => {
    const events = [START(), ...textEvents("ok"), ...END()];
    const body = events.map((event) => `data: ${JSON.stringify(event)}`).join("\n\n");
    const { connection } = fakeConnection([
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
    ]);

    expect(
      (await chatOn(connection).invoke([new HumanMessage("hi")], { callbacks: [new Asker()] }))
        .content,
    ).toBe("ok");
  });

  it("a delta's usage overrides what message_start said, a null one does not", async () => {
    const { answer } = await ask([
      START(usageOf({ input_tokens: 10, cache_read_input_tokens: 5 })),
      ...textEvents("x"),
      ...END("end_turn", { output_tokens: 9, input_tokens: 12, cache_read_input_tokens: null }),
    ]);

    expect(answer.usage_metadata).toMatchObject({ input_tokens: 17, output_tokens: 9 });
    expect(answer.usage_metadata?.input_token_details).toMatchObject({ cache_read: 5 });
    const { answer: bare } = await ask([START(), ...textEvents("x"), ...END("end_turn", {})]);
    expect(bare.usage_metadata).toMatchObject({ input_tokens: 10, output_tokens: 1 });
  });

  it("carries the one-hour writes of the stream to the price", async () => {
    const { answer } = await ask([
      START(
        usageOf({
          input_tokens: 10,
          cache_creation_input_tokens: 100,
          cache_creation: { ephemeral_1h_input_tokens: 100 },
        }),
      ),
      ...textEvents("x"),
      ...END(),
    ]);

    const record = recordUsage("agent", { model: MODEL, price: PRICE, modelProvider: "p" }, answer);
    expect(record.costUsd).toBeCloseTo((10 * 3 + 100 * 6 + 7 * 15) / 1_000_000, 10);
  });
});

describe("#1517 AC3: a stream that fails", () => {
  const failed = async (events: readonly object[], reply?: Response) => {
    const { connection } = fakeConnection([reply ?? stream(events)]);
    const asker = new Asker();
    const error: unknown = await chatOn(connection, { price: PRICE })
      .invoke([new HumanMessage("hi")], { callbacks: [asker] })
      .catch((thrown: unknown) => thrown);
    return { error, tokens: asker.tokens };
  };

  it("an error event after text fails the call with what it had used: message_start's input, the output counted", async () => {
    const text = "x".repeat(40);
    const { error, tokens } = await failed([
      START(
        usageOf({
          input_tokens: 500,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 50,
          output_tokens: 1,
        }),
      ),
      ...textEvents(text).slice(0, 2),
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    ]);

    expect(error).toBeInstanceOf(AnthropicError);
    expect(error).toMatchObject({ status: 529, type: "overloaded_error", message: "Overloaded" });
    // what was streamed before the failure was heard; the failure retracts it above
    expect(tokens).toEqual([text]);
    const spend = partialSpendOf(error);
    expect(spend?.usage).toEqual({
      inputTokens: 650,
      // 40 characters came: ten tokens, more than message_start's one
      outputTokens: 10,
      cacheReadTokens: 100,
      cacheWriteTokens: 50,
    });
  });

  it("charges the output counted from the text that came, once, priced as a completed call is", async () => {
    const { error } = await failed([
      START(usageOf({ input_tokens: 500 })),
      ...textEvents("y".repeat(400)).slice(0, 2),
      { type: "error", error: { type: "api_error", message: "boom" } },
    ]);

    const record = partialUsageRecordOf(
      "agent",
      { model: MODEL, price: PRICE, modelProvider: "p" },
      error,
      { requestChars: 100, answerChars: 400 },
    );
    expect(record).toMatchObject({
      inputTokens: 500,
      outputTokens: 100,
      costSource: "price-table",
    });
    expect(record?.costUsd).toBeCloseTo((500 * 3 + 100 * 15) / 1_000_000, 10);
  });

  it("counts the thinking and the tool JSON it streamed, and prices a one-hour write apart", async () => {
    const { error } = await failed([
      START(
        usageOf({
          input_tokens: 10,
          cache_creation_input_tokens: 100,
          cache_creation: { ephemeral_1h_input_tokens: 100 },
        }),
      ),
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "t".repeat(40) },
      },
      ...toolEvents(1, "tu", "a", "j".repeat(40)).slice(0, 2),
      { type: "error", error: { type: "api_error", message: "boom" } },
    ]);

    const record = partialUsageRecordOf(
      "agent",
      { model: MODEL, price: PRICE, modelProvider: "p" },
      error,
      {
        requestChars: 0,
        answerChars: 0,
      },
    );
    expect(record).toMatchObject({ inputTokens: 110, outputTokens: 20, cacheWriteTokens: 100 });
    expect(record?.costUsd).toBeCloseTo((10 * 3 + 100 * 6 + 20 * 15) / 1_000_000, 10);
  });

  it("an error event with no shape is the server's failure", async () => {
    const { error } = await failed([START(), { type: "error" }]);

    expect(error).toMatchObject({ status: 500, type: "api_error", message: "the call failed" });
  });

  it("a stream that ends without message_stop is a failure, never a partial answer", async () => {
    const { error } = await failed([START(), ...textEvents("half")]);

    expect(error).toBeInstanceOf(EventStreamError);
    expect(partialSpendOf(error)?.usage.inputTokens).toBe(10);
  });

  it("a stream without message_start has no usage to charge, and no answer", async () => {
    const { error } = await failed([...textEvents("x"), ...END()]);

    expect(error).toBeInstanceOf(EventStreamError);
    expect(partialSpendOf(error)).toBeUndefined();
  });

  it("a message_start that holds no message, or a usage it cannot count, fails closed", async () => {
    expect((await failed([{ type: "message_start" }])).error).toBeInstanceOf(EventStreamError);
    const bad = START({ input_tokens: -1, output_tokens: 1 });
    expect(((await failed([bad, ...END()])).error as Error).message).toContain(
      "usage.input_tokens",
    );
    const nameless = { type: "message_start", message: { usage: usageOf() } };
    expect(((await failed([nameless, ...END()])).error as Error).message).toContain(
      "names no model",
    );
  });

  it("an HTTP error before the stream is the call's error", async () => {
    const { error } = await failed([], apiError(429, "rate_limit_error", { "retry-after": "3" }));

    expect(error).toMatchObject({ status: 429, type: "rate_limit_error" });
  });
});

describe("#1517 AC3: the stream guard reads Anthropic's events", () => {
  const scan = (...events: object[]) => {
    const scanner = new EventScanner();
    return events.flatMap((event) =>
      scanner.push(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
    );
  };

  it("content: text, thinking, tool JSON, a signature, a tool call or redacted thinking starting", () => {
    const delta = (value: object) => ({ type: "content_block_delta", index: 0, delta: value });

    expect(scan(delta({ type: "text_delta", text: "a" }))).toEqual([{ kind: "content" }]);
    expect(scan(delta({ type: "thinking_delta", thinking: "a" }))).toEqual([{ kind: "content" }]);
    expect(scan(delta({ type: "input_json_delta", partial_json: "{" }))).toEqual([
      { kind: "content" },
    ]);
    expect(scan(delta({ type: "signature_delta", signature: "s" }))).toEqual([{ kind: "content" }]);
    expect(
      scan({
        type: "content_block_start",
        content_block: { type: "tool_use", id: "x", name: "y" },
      }),
    ).toEqual([{ kind: "content" }]);
    expect(
      scan({
        type: "content_block_start",
        content_block: { type: "redacted_thinking", data: "x" },
      }),
    ).toEqual([{ kind: "content" }]);
  });

  it("says nothing of what is no content: starts, empty deltas, stops, pings, a text block's start", () => {
    const delta = (value: object) => ({ type: "content_block_delta", index: 0, delta: value });

    expect(scan(START())).toEqual([]);
    expect(scan({ type: "ping" })).toEqual([]);
    expect(scan({ type: "content_block_stop", index: 0 })).toEqual([]);
    expect(scan({ type: "message_delta", delta: { stop_reason: "end_turn" } })).toEqual([]);
    expect(
      scan({ type: "content_block_start", content_block: { type: "text", text: "" } }),
    ).toEqual([]);
    expect(scan({ type: "content_block_start", content_block: "x" })).toEqual([]);
    expect(scan({ type: "content_block_start" })).toEqual([]);
    expect(scan(delta({ type: "text_delta", text: "" }))).toEqual([]);
    expect(scan(delta({ type: "input_json_delta", partial_json: "" }))).toEqual([]);
    expect(scan(delta({ type: "text_delta", text: 1 }))).toEqual([]);
    expect(scan({ type: "content_block_delta", delta: "x" })).toEqual([]);
    expect(scan({ type: "message_start", delta: { text: "x" } })).toEqual([]);
  });

  it("the end is message_stop", () => {
    expect(scan({ type: "message_stop" })).toEqual([{ kind: "end" }]);
  });

  it("an error event is the failure its type means", () => {
    const error = (type: unknown, message?: unknown) =>
      scan({ type: "error", error: { type, message } });

    expect(error("overloaded_error", "busy")).toEqual([
      { kind: "error", message: "busy", failure: ModelFailure.ServerError },
    ]);
    expect(error("api_error", "x")[0]).toMatchObject({ failure: ModelFailure.ServerError });
    expect(error("rate_limit_error", "x")[0]).toMatchObject({ failure: ModelFailure.RateLimited });
    expect(error("invalid_request_error", "x")[0]).toMatchObject({ failure: undefined });
    expect(error("authentication_error", "x")[0]).toMatchObject({ failure: undefined });
    expect(error("permission_error", "x")[0]).toMatchObject({ failure: undefined });
    expect(error("never_heard_of", "x")[0]).toMatchObject({ failure: ModelFailure.ServerError });
    expect(error(7, 7)[0]).toMatchObject({
      message: "the stream failed",
      failure: ModelFailure.ServerError,
    });
    expect(scan({ type: "error" })[0]).toMatchObject({
      message: "the stream failed",
      failure: ModelFailure.ServerError,
    });
  });

  it("leaves OpenAI's events to their own reader", () => {
    expect(scan({ choices: [{ delta: { content: "a" } }] })).toEqual([{ kind: "content" }]);
    expect(scan({ type: "response.created", choices: [] })).toEqual([]);
    expect(scan({ error: { message: "x", code: 429 } })[0]).toMatchObject({
      failure: ModelFailure.RateLimited,
    });
  });
});

describe("#1517 AC3: retries through the provider's fetch", () => {
  const options = {
    provider: "anthropic-test",
    timeout: ms(10_000),
    maxStreamDuration: ms(10_000),
    retryPolicy: RetryPolicy.fixed({
      maxAttempts: 3,
      delay: ms(1),
      retryOn: [ModelFailure.RateLimited, ModelFailure.ServerError, ModelFailure.Timeout],
    }),
  };

  it("an overloaded_error before any content is retried, the next attempt answers", async () => {
    const fake = fakeConnection([
      stream([
        START(),
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
      ]),
      stream([START(), ...textEvents("ok"), ...END()]),
    ]);
    const model = chatOn({
      ...fake.connection,
      fetch: resilientFetch(options, fake.connection.fetch),
    });

    const answer = await model.invoke([new HumanMessage("hi")], { callbacks: [new Asker()] });

    expect(answer.content).toBe("ok");
    expect(fake.sent).toHaveLength(2);
  });

  it("an invalid_request_error event is no provider failure: not retried", async () => {
    const fake = fakeConnection([
      stream([
        START(),
        { type: "error", error: { type: "invalid_request_error", message: "bad" } },
      ]),
    ]);
    const model = chatOn({
      ...fake.connection,
      fetch: resilientFetch(options, fake.connection.fetch),
    });

    const error: unknown = await model
      .invoke([new HumanMessage("hi")], { callbacks: [new Asker()] })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ type: "invalid_request_error", status: 400 });
    expect(fake.sent).toHaveLength(1);
  });

  it("a 529 answer is retried like any 5xx, and a stream that stops short of message_stop is a failed attempt", async () => {
    const fake = fakeConnection([
      apiError(529, "overloaded_error"),
      stream([START(), ...textEvents("hi")]),
      stream([START(), ...textEvents("ok"), ...END()]),
    ]);
    const model = chatOn({
      ...fake.connection,
      fetch: resilientFetch(options, fake.connection.fetch),
    });

    const error: unknown = await model
      .invoke([new HumanMessage("hi")], { callbacks: [new Asker()] })
      .catch((thrown: unknown) => thrown);

    // the 529 is retried; the second answer streamed text and then ended without message_stop: a failure, not a success
    expect(error).toBeInstanceOf(EventStreamError);
    expect(fake.sent).toHaveLength(2);
  });
});

describe("#1517: the provider's token rate limit reads Anthropic's usage", () => {
  it("sums the input, the cache reads and writes and the output of a JSON answer", () => {
    const body = JSON.stringify({
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 30,
        output_tokens: 40,
        cache_creation: { ephemeral_1h_input_tokens: 5 },
      },
    });

    expect(tokensIn(body)).toBe(100);
  });

  it("reads a stream's input from its head and its output from its tail", () => {
    const head = `data: ${JSON.stringify(START(usageOf({ input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 1 })))}\n\n`;
    const tail = `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 40 } })}\n\n`;

    expect(tokensIn(tail, head)).toBe(100);
    // the tail's own report of the input wins: a message_delta may say it again
    expect(tokensIn(`"input_tokens": 12, "output_tokens": 40`, head)).toBe(12 + 20 + 30 + 40);
    // no output reported at all: the input alone
    expect(tokensIn("", `"input_tokens": 5`)).toBe(5);
  });

  it("keeps only the first 8 KiB of a body as its head: a usage report further in is the tail's or none", async () => {
    const filler = (size: number): string => `: ${"x".repeat(size)}\n\n`;
    const report = `data: ${JSON.stringify({ usage: { input_tokens: 5, output_tokens: 9 } })}\n\n`;
    const released: number[] = [];
    const chunks = [filler(6_000), filler(4_000) + report, filler(20_000)];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });

    await releasedAtBodyEnd(new Response(body), (tokens) => {
      released.push(tokens);
      return Promise.resolve();
    }).text();

    expect(released).toEqual([0]);
  });

  it("still reads OpenAI-compatible usage, and total_tokens first", () => {
    expect(tokensIn(`"prompt_tokens": 3, "completion_tokens": 4`)).toBe(7);
    expect(tokensIn(`"total_tokens": 9, "input_tokens": 100`)).toBe(9);
    expect(tokensIn("nothing")).toBe(0);
    // "cache_read_input_tokens" alone is no input_tokens report
    expect(tokensIn(`"cache_read_input_tokens": 3`)).toBe(0);
  });

  it("releases a long stream's tokens with its head kept, whatever the tail forgot", async () => {
    const head = `data: ${JSON.stringify(START(usageOf({ input_tokens: 77, output_tokens: 1 })))}\n\n`;
    const filler = `: ${"x".repeat(20_000)}\n\n`;
    const tail = `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 23 } })}\n\n`;
    const released: number[] = [];

    const response = releasedAtBodyEnd(new Response(head + filler + tail), (tokens) => {
      released.push(tokens);
      return Promise.resolve();
    });
    await response.text();

    expect(released).toEqual([100]);
  });
});
