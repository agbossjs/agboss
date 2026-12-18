/**
 * #1620 AC1 — the stores of a dry run read through and write to an overlay: a thread's real turns
 * are read, and nothing a dry run appends or saves reaches production.
 */
import { describe, expect, it } from "vitest";
import { ReadThroughFileRepository } from "../../src/app/dry-run-file-stores.js";
import { ReadThroughRecordRepository } from "../../src/app/dry-run-stores.js";
import { RandomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryFileRepository as ProductionFiles } from "../../src/infrastructure/in-memory-file.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { usd } from "../../src/units/index.js";

const turn = (runId: string, threadId: string) => ({
  runId,
  threadId,
  tenantId: "default",
  workflow: "checkout-workflow",
  task: "task",
  replyWith: "reply",
  status: "answered" as const,
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0.01),
  promptVersion: "p1",
  modelVersion: "m1",
  replayOf: null,
  configVersion: null,
  configHash: null,
});

const recordsOf = () =>
  new InMemoryExecutionRecordRepository(new VirtualClock(), new RandomIdGenerator());

describe("#1620 AC1 read-through stores", () => {
  it("AC1: a turn a dry run appends to a real thread is read with the real ones and never reaches production", async () => {
    const production = recordsOf();
    const overlay = recordsOf();
    await production.createThread({
      workflow: "checkout-workflow",
      tenantId: "default",
      threadId: "t-1",
      ownerId: "u-1",
    });
    await production.append(turn("run-real", "t-1"));
    const through = new ReadThroughRecordRepository(production, overlay);

    await through.append(turn("run-dry", "t-1"));

    expect((await through.lastTurns("default", "t-1", 10)).map((one) => one.runId).sort()).toEqual([
      "run-dry",
      "run-real",
    ]);
    expect((await production.lastTurns("default", "t-1", 10)).map((one) => one.runId)).toEqual([
      "run-real",
    ]);
  });

  it("AC1: a thread a dry run creates exists for the run only", async () => {
    const production = recordsOf();
    const through = new ReadThroughRecordRepository(production, recordsOf());

    const id = await through.createThread({
      workflow: "checkout-workflow",
      tenantId: "default",
      threadId: "t-new",
      ownerId: "u-1",
    });

    expect(await through.hasThread("checkout-workflow", "default", id)).toBe(true);
    expect(await production.hasThread("checkout-workflow", "default", id)).toBe(false);
  });
});

describe("#1620 AC1 read-through files", () => {
  it("AC1: a file a dry run saves is read back by the run and is not in production", async () => {
    const production = new ProductionFiles(new InMemoryDatabase());
    const through = new ReadThroughFileRepository(production);
    const key = { tenantId: "default", fileId: "f-1" } as never;

    await through.save({
      ...(key as object),
      bytes: new Uint8Array([1]),
      mediaType: "text/plain",
    } as never);

    expect(await through.findBytes(key)).toEqual(new Uint8Array([1]));
    expect(await production.findBytes(key)).toBeUndefined();
  });
});
