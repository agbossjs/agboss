/**
 * #899: whether a call finished its answer, read from what the framework's own drivers write in a message's
 * metadata — a whole answer and a streamed one. A stop the driver has no word for is told as `stop_reason` alone.
 */
import { describe, expect, it } from "vitest";
import { HumanMessage, type AIMessage } from "../../src/langchain-adapter/messages.js";
import { unfinishedReasonOf } from "../../src/models/finish-reason.js";
import * as anthropic from "./anthropic/anthropic.fixture.js";
import * as azure from "./azure/azure.fixture.js";
import * as bedrock from "./bedrock/bedrock.fixture.js";

interface Chat {
  invoke(input: HumanMessage[]): Promise<AIMessage>;
  stream(input: HumanMessage[]): Promise<AsyncIterable<AIMessage>>;
}

const ASK = [new HumanMessage("hi")];

/** A streamed answer's metadata is its last chunk's. */
async function streamed(chat: Chat): Promise<AIMessage> {
  let last: AIMessage | undefined;
  for await (const chunk of await chat.stream(ASK)) last = chunk;
  if (last === undefined) throw new Error("no chunk");
  return last;
}

const DRIVERS: Record<string, (stop: string) => Promise<AIMessage>> = {
  "anthropic, whole": (stop) =>
    anthropic
      .chatOn(
        anthropic.fakeConnection([
          anthropic.message([{ type: "text", text: "a" }], { stop_reason: stop }),
        ]).connection,
      )
      .invoke(ASK),
  "anthropic, streamed": (stop) =>
    streamed(
      anthropic.chatOn(
        anthropic.fakeConnection([
          anthropic.stream([
            anthropic.START(),
            ...anthropic.textEvents("a"),
            ...anthropic.END(stop),
          ]),
        ]).connection,
      ),
    ),
  "bedrock, whole": (stop) =>
    bedrock
      .chatOn(
        bedrock.fakeConnection([bedrock.converse([{ text: "a" }], { stopReason: stop })])
          .connection,
      )
      .invoke(ASK),
  "bedrock, streamed": (stop) =>
    streamed(
      bedrock.chatOn(
        bedrock.fakeConnection([
          bedrock.eventStream([bedrock.START(), ...bedrock.textFrames("a"), ...bedrock.END(stop)]),
        ]).connection,
      ),
    ),
  "azure, whole": (stop) =>
    azure
      .chatOn(azure.fakeConnection([azure.completion({ content: "a" }, {}, stop)]).connection)
      .invoke(ASK),
  "azure, streamed": (stop) =>
    streamed(
      azure.chatOn(
        azure.fakeConnection([
          azure.stream([azure.delta("a"), azure.finish(stop), azure.usageChunk()]),
        ]).connection,
      ),
    ),
};

const CASES: readonly [string, readonly [string, string | undefined][]][] = [
  [
    "anthropic",
    [
      ["end_turn", undefined],
      ["stop_sequence", undefined],
      ["max_tokens", "length"],
      ["model_context_window_exceeded", "length"],
      ["refusal", "content_filter"],
      ["tool_use", "tool_calls"],
      ["pause_turn", "unknown"],
      ["a_reason_of_tomorrow", "unknown"],
      ["constructor", "unknown"],
    ],
  ],
  [
    "bedrock",
    [
      ["end_turn", undefined],
      ["model_context_window_exceeded", "length"],
      ["guardrail_intervened", "content_filter"],
      ["malformed_model_output", "unknown"],
      ["a_reason_of_tomorrow", "unknown"],
    ],
  ],
  [
    "azure",
    [
      ["stop", undefined],
      ["length", "length"],
      ["content_filter", "content_filter"],
      ["a_reason_of_tomorrow", "unknown"],
      ["constructor", "unknown"],
    ],
  ],
];

const EVERY = CASES.flatMap(([provider, stops]) =>
  ["whole", "streamed"].flatMap((how) =>
    stops.map(([stop, reason]) => [`${provider}, ${how}`, stop, reason] as const),
  ),
);

describe("#899: whether an answer was finished, by what a driver says of it", () => {
  it.each(EVERY)("%s: %s is %s", async (driver, stop, reason) => {
    const message = await DRIVERS[driver]?.(stop);

    expect(message?.response_metadata).toBeDefined();
    expect(message === undefined ? "none" : unfinishedReasonOf(message)).toBe(reason);
  });
});
