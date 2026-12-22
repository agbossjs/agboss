/**
 * #1618 AC5: Bedrock's binary `application/vnd.amazon.eventstream` under the guard every streamed answer
 * has — read up to its first content (a throttle there is a failure to retry, a corrupt frame a thrown one),
 * then replayed whole to the caller and watched to its `metadata` frame.
 */
import { describe, expect, it } from "vitest";
import {
  EventStreamError,
  guardedAwsEventStream,
  type StreamEnd,
} from "../../../src/models/calls/event-stream-guard.js";
import { AwsEventStreamError } from "../../../src/cloud/aws-event-stream.js";
import { ModelFailure } from "../../../src/models/model-failure.js";
import { encodeAwsFrame } from "../../cloud/aws-event-stream-encoder.js";

const event = (eventType: string, payload: unknown): Uint8Array =>
  encodeAwsFrame({ eventType, payload: JSON.stringify(payload) });
const text = (value: string): Uint8Array =>
  event("contentBlockDelta", { contentBlockIndex: 0, delta: { text: value } });
const metadata = event("metadata", { usage: { inputTokens: 3, outputTokens: 2 } });

/** A body of `parts`, one read each, as Bedrock answers it. */
function bodyOf(parts: readonly Uint8Array[]): Response {
  const queue = [...parts];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = queue.shift();
      if (next === undefined) controller.close();
      else controller.enqueue(next);
    },
  });
  return new Response(body, {
    headers: { "content-type": "application/vnd.amazon.eventstream" },
  });
}

async function guarded(parts: readonly Uint8Array[]) {
  const ends: StreamEnd[] = [];
  const guard = await guardedAwsEventStream(bodyOf(parts), {
    settle: (end) => {
      ends.push(end);
      return Promise.resolve();
    },
    aborted: () => false,
  });
  return { guard, ends };
}

const bytesOf = async (response: Response): Promise<Uint8Array> =>
  new Uint8Array(await response.arrayBuffer());

describe("#1618 AC5: the guard over a binary event stream", () => {
  it("passes a complete stream through byte for byte and tells its end once, at the metadata frame", async () => {
    const parts = [event("messageStart", { role: "assistant" }), text("a"), text("b"), metadata];
    const { guard, ends } = await guarded(parts);

    expect(guard.watched).toBe(true);
    expect(guard.failure).toBeUndefined();
    expect(await bytesOf(guard.response)).toEqual(new Uint8Array(Buffer.concat(parts)));
    expect(ends).toEqual(["completed"]);
  });

  it("a throttle before any content is the call's failure: a rate limit, not watched", async () => {
    const throttle = encodeAwsFrame({
      messageType: "exception",
      exceptionType: "throttlingException",
      payload: JSON.stringify({ message: "slow down" }),
    });
    const { guard, ends } = await guarded([event("messageStart", { role: "assistant" }), throttle]);

    expect(guard.watched).toBe(false);
    expect(guard.failure).toBe(ModelFailure.RateLimited);
    expect(ends).toEqual([]);
  });

  it("a corrupt frame before any content is thrown; a body with no content is an EventStreamError", async () => {
    const broken = text("a");
    broken[broken.length - 1] = (broken.at(-1) ?? 0) ^ 1;

    await expect(guarded([broken])).rejects.toThrow(AwsEventStreamError);
    await expect(guarded([event("messageStart", { role: "assistant" })])).rejects.toThrow(
      EventStreamError,
    );
  });
});
