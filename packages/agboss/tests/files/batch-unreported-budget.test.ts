/**
 * #899: the files of one batch are made one after another, and what the earlier ones spent is in no budget
 * until the batch returns — so the check before each model call counts it, and the call that the earlier
 * spend already crossed is refused.
 */
import { describe, expect, it } from "vitest";
import { BudgetScope } from "../../src/budgets/budget.js";
import { BudgetMeter } from "../../src/budgets/execution-budgets.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import { DEFAULT_FILE_LIMITS } from "../../src/files/file-policy.js";
import { resolvedFilesOf } from "../../src/files/file-settings.js";
import { FileView, ModelFiles } from "../../src/files/model-files.js";
import {
  NO_FILES,
  filePiecesOf,
  type FileRuntime,
  type SourceFile,
} from "../../src/files/visit-files.js";
import { recordToolCost } from "../../src/finops/usage.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { kilobytes, megabytes, seconds } from "../../src/units/index.js";
import { PDF_BYTES, inline } from "./reader.factory.js";
import { NO_REDACTION } from "./runtime-parts.js";

const settings = resolvedFilesOf({
  agent: ModelFiles.of({ views: [FileView.Transcription], maxFiles: 5 }).options,
  defaults: undefined,
  limits: DEFAULT_FILE_LIMITS,
  hasPiiPolicy: false,
});

/** Each transcription costs $0.60 and is counted in `made`. */
function runtimeOf(made: string[]): FileRuntime {
  return {
    agent: "reader-agent",
    settings,
    maxResultSize: kilobytes(8),
    ...NO_REDACTION,
    transcriberKey: () => "t",
    transcribe: () => {
      made.push("transcribed");
      return Promise.resolve({ text: "text", usage: recordToolCost("files:transcriber", 0.6) });
    },
    context: () => ({
      store: new InMemoryFileRepository(new InMemoryDatabase()),
      tenantId: "t",
      ownerId: "o",
      signal: new AbortController().signal,
      clock: new VirtualClock(),
      transport: () => Promise.reject(new Error("no network")),
      allowedOrigins: [],
      fetchTimeout: seconds(1),
      maxFileSize: megabytes(1),
    }),
  };
}

const source = (name: string): SourceFile => ({
  descriptor: inline(Buffer.concat([PDF_BYTES, Buffer.from(name)]), "application/pdf", name),
  field: "f",
  producer: "p",
});

describe("#899: a batch's earlier files' spend counts at each later model call", () => {
  it("files 1 and 2 cross a $1 budget: file 3's call is refused, and only two were made", async () => {
    const made: string[] = [];
    const meter = new BudgetMeter(
      [
        {
          budget: { name: "execution-budget" },
          scope: BudgetScope.Execution,
          key: "e-1",
          maxSpend: 1,
        },
      ],
      new InMemoryCostLedgerRepository(),
      new VirtualClock(new Date("2026-12-23T12:00:00.000Z")),
      0,
    );

    const error = await filePiecesOf({
      runtime: runtimeOf(made),
      files: [source("a.pdf"), source("b.pdf"), source("c.pdf")],
      tally: NO_FILES,
      cache: {},
      first: 1,
      beforeModelCall: (unreported) => {
        meter.check(0, ["reader-agent"], [], unreported);
      },
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(LimitError.Budget);
    expect(made).toEqual(["transcribed", "transcribed"]);
  });

  it("under the budget every file is made, and the spend is returned once each", async () => {
    const made: string[] = [];
    const seen: number[] = [];

    const result = await filePiecesOf({
      runtime: runtimeOf(made),
      files: [source("a.pdf"), source("b.pdf"), source("c.pdf")],
      tally: NO_FILES,
      cache: {},
      first: 1,
      beforeModelCall: (unreported) => seen.push(unreported?.length ?? 0),
    });

    expect(seen).toEqual([0, 1, 2]);
    expect(result.usage).toHaveLength(3);
  });
});
