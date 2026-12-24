/**
 * #899: the files of one batch are made one after another, and what each call spent is counted as it returns —
 * so the check before the next one sees it — and leaves the batch once: with its pieces, or with its failure.
 */
import { describe, expect, it, vi } from "vitest";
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
import { recordToolCost, type UsageRecord } from "../../src/finops/usage.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { testFrame } from "../helpers/frame.js";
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
  const threeFiles = (made: string[]) => ({
    runtime: runtimeOf(made),
    files: [source("a.pdf"), source("b.pdf"), source("c.pdf")],
    tally: NO_FILES,
    cache: {},
    first: 1,
  });
  const meterOf = (maxSpend: number, ledger = new InMemoryCostLedgerRepository()) =>
    new BudgetMeter(
      [
        {
          budget: { name: "execution-budget" },
          scope: BudgetScope.Execution,
          key: "e-1",
          maxSpend,
        },
      ],
      ledger,
      new VirtualClock(new Date("2026-12-23T12:00:00.000Z")),
      0,
    );

  it("files 1 and 2 cross a $1 budget: file 3's call is refused, only two were made, and both leave with the failure", async () => {
    const made: string[] = [];
    const failed: UsageRecord[] = [];
    const ledger = new InMemoryCostLedgerRepository();
    const save = vi.spyOn(ledger, "saveAll");
    const meter = meterOf(1, ledger);

    const error = await filePiecesOf({
      ...threeFiles(made),
      beforeModelCall: () => {
        meter.check(0, ["reader-agent"]);
      },
      tallySpend: (records) => meter.tally(records),
      onFailedSpend: (records) => failed.push(...records),
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    // what the failed step is told is written already: recording it again adds nothing
    await meter.record(failed);

    expect(error).toBeInstanceOf(LimitError.Budget);
    expect(made).toEqual(["transcribed", "transcribed"]);
    expect(failed.map((record) => record.costUsd)).toEqual([0.6, 0.6]);
    expect(save.mock.calls.flatMap(([, entries]) => entries)).toHaveLength(2);
  });

  it("a failure is told to the step when the caller does not keep it itself", async () => {
    const reported: UsageRecord[] = [];
    const frame = testFrame();
    const gone = new Error("gone");
    let checks = 0;

    const run = runInFrame(
      { ...frame, services: { reportUsage: (record) => void reported.push(record) } },
      () =>
        filePiecesOf({
          ...threeFiles([]),
          beforeModelCall: () => {
            checks += 1;
            if (checks === 2) throw gone;
          },
          tallySpend: (records) => records,
        }),
    );

    await expect(run).rejects.toBe(gone);
    expect(reported.map((record) => record.caller)).toEqual(["tool:files:transcriber"]);
  });

  it("under the budget every file is made, and the records counted are returned once each, to no failure", async () => {
    const made: string[] = [];
    const meter = meterOf(100);
    const failed = vi.fn();

    const result = await filePiecesOf({
      ...threeFiles(made),
      beforeModelCall: () => {
        meter.check(0, []);
      },
      tallySpend: (records) => meter.tally(records),
      onFailedSpend: failed,
    });

    expect(made).toHaveLength(3);
    expect(result.usage).toHaveLength(3);
    expect(result.usage.every((record) => record.ledger !== undefined)).toBe(true);
    expect(failed).not.toHaveBeenCalled();
  });
});
