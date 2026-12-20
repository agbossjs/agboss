/**
 * #1611 (files-pii shard): the span of a file's redaction and of its transcription — its name, its kind, the
 * media type and size of the file (never its bytes) — and the spend the transcription's span carries.
 */
import { AIMessage, type BaseMessage } from "../../src/langchain-adapter/index.js";
import { describe, expect, it, vi } from "vitest";
import { transcribed } from "../../src/files/model-file-transcriber-work.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { ModelImageRedactor } from "../../src/files/file-redactor.js";
import { ModelFileTranscriber } from "../../src/files/file-transcriber.js";
import type { ModelBinding } from "../../src/llm/registry.js";
import type {
  InternalSpanSpec,
  SpanEmitter,
  SpanHandle,
} from "../../src/tracing/internal-spans.js";
import { usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { sha256Of } from "./reader.factory.js";

vi.mock("../../src/files/model-file-transcriber-work.js", async (original) => {
  const real = await original<typeof import("../../src/files/model-file-transcriber-work.js")>();
  return { ...real, transcribed: vi.fn(real.transcribed) };
});

/** A frame whose spans are told, with the usage each span was given; `ran` says whether the span runs its work. */
function tracedFrame(isRunning: boolean) {
  const specs: InternalSpanSpec[] = [];
  const usages: unknown[] = [];
  const handle: SpanHandle = {
    traceparent: `00-${"1".repeat(32)}-${"2".repeat(16)}-01`,
    traceHeaders: {},
    setUsage: (usage) => void usages.push(usage),
    setOutput: () => undefined,
  };
  const tracing: SpanEmitter = {
    span: (_frame, spec, work) => {
      specs.push(spec);
      // a span that does not run gives back what the caller's work would have (here: nothing it reads)
      return isRunning ? work(handle) : Promise.resolve("not run" as never);
    },
    bind: (_trace, work) => work(),
  };
  const base = testFrame();
  return { specs, usages, frame: { ...base, execution: { ...base.execution, tracing } } };
}

const bytes = Buffer.from("ABCDE");
const file = { mediaType: "image/png", bytes, sha256: sha256Of(bytes) };
const binding = (withUsage: boolean): ModelBinding =>
  ({
    model: {
      invoke: (_messages: readonly BaseMessage[]) =>
        Promise.resolve(
          new AIMessage({
            content: "SEEN",
            ...(withUsage
              ? { usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }
              : {}),
          }),
        ),
    },
    settings: { model: "vision-1", price: { inputPerMillion: usd(1), outputPerMillion: usd(2) } },
  }) as never;
const OPTIONS = { signal: new AbortController().signal, tenantId: "t" };

describe("#1611: the span of a file's transformation", () => {
  const safeAttributes = { "agboss.file.media_type": "image/png", "agboss.file.bytes": 5 };

  it("a redaction is a client span of its own with the file's type and size, never its bytes", async () => {
    const { specs, frame } = tracedFrame(false);

    const result = await runInFrame(frame, () =>
      new ModelImageRedactor().redactWith(binding(true), "agent", file, OPTIONS as never),
    );

    expect(result).toBe("not run");
    expect(specs).toStrictEqual([
      { name: "file-redactor", operation: "file-transform", kind: "client", safeAttributes },
    ]);
  });

  it("a transcription is a client span of its own, and carries the spend of the call", async () => {
    const { specs, usages, frame } = tracedFrame(true);

    const result = await runInFrame(frame, () =>
      new ModelFileTranscriber().transcribeWith(binding(true), file, OPTIONS),
    );

    expect(specs).toStrictEqual([
      { name: "file-transcriber", operation: "file-transform", kind: "client", safeAttributes },
    ]);
    expect(result.text).toBe("SEEN");
    expect(result.usage).toBeDefined();
    expect(usages).toStrictEqual([result.usage]);
  });

  it("a transcription that reports no spend sets none on its span", async () => {
    const { usages, frame } = tracedFrame(true);
    vi.mocked(transcribed).mockResolvedValueOnce({ text: "plain" });

    const result = await runInFrame(frame, () =>
      new ModelFileTranscriber().transcribeWith(binding(true), file, OPTIONS),
    );

    expect(result).toStrictEqual({ text: "plain" });
    expect(usages).toStrictEqual([]);
  });
});
