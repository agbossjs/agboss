/**
 * #1356 (files-pii mutation shard): the cost caller a file model's spend is reported under when its call fails
 * after the provider billed: `files:transcriber` and `files:redactor`.
 */
import { AIMessage, type BaseMessage } from "../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { transcribed } from "../../src/files/model-file-transcriber-work.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import type { ModelBinding } from "../../src/llm/registry.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { withPartialSpend } from "../../src/models/transport/stream-partial.js";
import { ZERO_USAGE } from "../../src/finops/usage.js";
import { usd } from "../../src/units/index.js";
import { sha256Of } from "./reader.factory.js";
import { testFrame } from "../helpers/frame.js";

/** A failure that carries what the provider billed before it failed. */
const failure = (): Error => {
  const error = new Error("model down");
  withPartialSpend(error, { usage: { ...ZERO_USAGE, inputTokens: 10, outputTokens: 5 } });
  return error;
};

const failing = (): ModelBinding =>
  ({
    model: {
      invoke: (_messages: readonly BaseMessage[]): Promise<AIMessage> => Promise.reject(failure()),
    },
    settings: { model: "vision-1", price: { inputPerMillion: usd(1), outputPerMillion: usd(2) } },
  }) as never;

describe("#1356: a failed call is billed under its component's caller", () => {
  it("the transcriber's", async () => {
    const reported: UsageRecord[] = [];
    const frame = testFrame();
    const bytes = Buffer.from("ABC");

    await runInFrame(
      { ...frame, services: { ...frame.services, reportUsage: (record) => reported.push(record) } },
      () =>
        transcribed(
          failing(),
          { mediaType: "image/png", bytes, sha256: sha256Of(bytes) },
          { signal: new AbortController().signal, tenantId: "t" },
        ).catch(() => undefined),
    );

    expect(reported.map((record) => record.caller)).toEqual(["files:transcriber"]);
  });
});
