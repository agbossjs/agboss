import { afterEach, describe, expect, vi } from "vitest";
import { FileSource, FileView, ModelFiles } from "../../src/files/model-files.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { NamesPiiPolicy } from "../pii/sensitive.fixture.js";
import { DollarTranscriber } from "./failed-step-spend.fixture.js";
import {
  FETCHABLE,
  FetchTool,
  inline,
  PDF_BYTES,
  PNG_BYTES,
  readerApplication,
} from "./reader.factory.js";

/**
 * #899: a model masked a tool's text result, then the result's file failed the step: the masking is one entry
 * of the ledger for one call of the model, and one call of the step's record.
 */
const { Application, Start, Agent } = readerApplication({
  keepsHistory: true,
  files: ModelFiles.of({
    views: [FileView.Transcription],
    sources: [FileSource.Input, FileSource.ToolResults],
    maxFiles: 1,
  }),
  providers: [InMemoryFileRepository, DollarTranscriber],
  piiPolicies: [NamesPiiPolicy],
});
const test = testWith(Application);

describe("#899: the masking of a tool's result whose file fails the step", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("is in the ledger and in the step's record once", async ({ app, mockModel }) => {
    const saved = vi.spyOn(InMemoryExecutionHistoryRepository.prototype, "save");
    const written = vi.spyOn(InMemoryCostLedgerRepository.prototype, "saveAll");
    FETCHABLE.set("one", inline(PDF_BYTES, "application/pdf", "one.pdf"));
    const detector = mockModel(NamesPiiPolicy);
    detector.thenReturnAlways(replyWith('{"found":[]}'));
    mockModel(Agent).thenReturn(callTool(FetchTool, { name: "one" }));
    const document = inline(PNG_BYTES, "image/png", "a.png");

    await expect(execute(app, Start, { document })).rejects.toBeInstanceOf(Error);

    const entries = written.mock.calls.flatMap(([, all]) => all);
    const masked = entries.filter(({ caller }) => caller.startsWith("pii:"));
    const texts = detector.requests.map((request) => JSON.stringify(request));
    expect(texts.filter((text) => text.includes("one.pdf"))).toHaveLength(1);
    expect(masked).toHaveLength(detector.requests.length);
    expect(saved.mock.calls.at(-1)?.[0].spend.calls).toBe(entries.length);
  });
});
