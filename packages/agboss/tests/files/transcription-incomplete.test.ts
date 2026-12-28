/**
 * #899: a transcription that is not the file's whole text — cut at the model's token limit, filtered, stopped, or
 * marked so by a project's own transcriber — fails the step: the agent never decides on part of a document it
 * takes for the whole. A tool that gave the file has run, so its answer is withheld instead (#1763). The call was made,
 * so it is billed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { sha256Of } from "../../src/files/file-bytes.js";
import { FileTranscriber, type TranscriptionResult } from "../../src/files/file-transcriber.js";
import { transcribed } from "../../src/files/model-file-transcriber-work.js";
import { FileSource, FileView, ModelFiles } from "../../src/files/model-files.js";
import { Injectable } from "../../src/index.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { SILENT_LOG } from "../../src/infrastructure/logger.js";
import { AIMessage } from "../../src/langchain-adapter/messages.js";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { seconds, usd } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { requestText } from "../pii/boundary.helpers.js";
import { FETCHABLE, FetchTool, inline, PNG_BYTES, readerApplication } from "./reader.factory.js";

const DOC = { document: inline(PNG_BYTES, "image/png", "receipt.png") };
const HALF = replyWith("TOTAL 12", { truncated: true });

/** What the ledger holds under `files:transcriber`. */
const transcriberEntries = () => {
  const written = vi.spyOn(InMemoryCostLedgerRepository.prototype, "saveAll");
  return () =>
    written.mock.calls
      .flatMap(([, entries]) => entries)
      .filter(({ caller }) => caller === "files:transcriber");
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("#899: a transcription that is not the whole text fails the step", () => {
  const input = readerApplication({ files: ModelFiles.of({ views: [FileView.Transcription] }) });
  testWith(input.Application)("a file of the input, cut", async ({ app, mockModel }) => {
    const billed = transcriberEntries();
    mockModel(FileTranscriber).thenReturn(HALF);
    const agent = mockModel(input.Agent);

    const error: unknown = await execute(app, input.Start, DOC).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(StepError.TranscriptionIncomplete);
    expect(error).toMatchObject({
      code: "step.transcription-incomplete",
      reason: expect.stringContaining("transcriptionMaxTokens") as unknown,
    });
    expect(agent.requests).toHaveLength(0);
    expect(billed()).toHaveLength(1);
  });

  const tools = readerApplication({
    files: ModelFiles.of({
      views: [FileView.Transcription],
      sources: [FileSource.ToolResults],
    }),
  });
  testWith(tools.Application)(
    "a file of a tool's result, cut: the answer is withheld, and the step goes on (#1763)",
    async ({ app, mockModel }) => {
      FETCHABLE.set("q", inline(PNG_BYTES, "image/png", "scan.png"));
      const billed = transcriberEntries();
      const ran = vi.spyOn(FetchTool.prototype, "execute");
      mockModel(FileTranscriber).thenReturn(HALF);
      const agent = mockModel(tools.Agent).thenReturn(
        callTool(FetchTool, { name: "q" }),
        replyWith("no answer"),
      );

      await execute(app, tools.Start, DOC);

      expect(agent.requests).toHaveLength(2);
      const read = agent.requests.map(requestText).join("\n");
      expect(read).toContain("the tool HAS run and what it did stands");
      expect(read).not.toContain("TOTAL 12");
      expect(ran).toHaveBeenCalledTimes(1);
      expect(billed()).toHaveLength(1);
    },
  );

  @Injectable()
  class PagedTranscriber extends FileTranscriber {
    transcribe(): Promise<TranscriptionResult> {
      return Promise.resolve({
        text: "page 1",
        incomplete: "pages 2-9 were skipped",
        cost: usd(1),
      });
    }
  }
  const own = readerApplication({
    files: ModelFiles.of({ views: [FileView.Transcription] }),
    providers: [PagedTranscriber],
  });
  testWith(own.Application)("a project's own transcriber says it", async ({ app }) => {
    const billed = transcriberEntries();

    await expect(execute(app, own.Start, DOC)).rejects.toMatchObject({
      code: "step.transcription-incomplete",
      reason: "pages 2-9 were skipped",
    });
    expect(billed().map(({ costUsd }) => costUsd)).toEqual([1]);
  });
});

describe("#899: the built-in transcriber says when its model did not finish", () => {
  const settings = {
    model: "test/transcriber",
    temperature: 0,
    maxTokens: 100,
    thinking: "default" as const,
    cache: true,
    timeout: seconds(1),
    maxRetries: 0,
    price: { inputPerMillion: usd(1), outputPerMillion: usd(1) },
  };
  const incompleteAfter = async (response_metadata: Record<string, unknown>) => {
    const model = new FakeListChatModel({ responses: ["unused"] });
    model.invoke = () =>
      Promise.resolve(new AIMessage({ content: "TEXT", response_metadata }) as never);
    const file = { mediaType: "image/png", bytes: PNG_BYTES, sha256: sha256Of(PNG_BYTES) };
    const options = { signal: new AbortController().signal, tenantId: "t" };
    const warnings: { code: string; message: string }[] = [];
    const log = {
      ...SILENT_LOG,
      warn: (code: string, message: string) => void warnings.push({ code, message }),
    };
    const result = await transcribed({ model, settings }, file, options, log);
    return { result, incomplete: result.incomplete, warnings };
  };

  it.each([
    [
      { finish_reason: "length" },
      "it was cut at the model's token limit: raise `transcriptionMaxTokens`, or split the file",
    ],
    [{ finish_reason: "content_filter" }, "the provider's content filter stopped it"],
    [{ finish_reason: "tool_calls" }, "the model stopped to call a tool"],
    [
      { stop_reason: "pause_turn" },
      "the model stopped for a reason the framework does not know: pause_turn",
    ],
  ])("%j", async (metadata, said) => {
    const { incomplete, warnings } = await incompleteAfter(metadata);
    expect(incomplete).toBe(said);
    expect(warnings).toEqual([]);
  });

  it.each([[{ finish_reason: "stop" }], [{ finish_reason: "end_turn" }]])(
    "%j is whole",
    async (metadata) => {
      const { result, incomplete, warnings } = await incompleteAfter(metadata);
      expect(incomplete).toBeUndefined();
      expect("incomplete" in result).toBe(false);
      expect(warnings).toEqual([]);
    },
  );

  it("takes a text with no reason as whole, and says so in the log", async () => {
    const { result, incomplete, warnings } = await incompleteAfter({});
    expect(incomplete).toBeUndefined();
    expect("incomplete" in result).toBe(false);
    expect(warnings).toEqual([
      {
        code: "files.transcription-end-unknown",
        message:
          "test/transcriber: its provider gave no reason for the end of a transcription — taken as whole, a cut one would not be noticed",
      },
    ]);
  });

  it("names the provider's own word when it is one, never a text", async () => {
    const word = await incompleteAfter({ stop_reason: "pause_turn" });
    expect(word.incomplete).toMatch(/does not know: pause_turn$/u);
    const text = await incompleteAfter({ finish_reason: "the card is 4111 1111" });
    expect(text.incomplete).toMatch(/does not know$/u);
  });
});
