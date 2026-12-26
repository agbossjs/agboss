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

const file = (fileId: string, ownerId = "o-1", tenantId = "default") => ({
  tenantId,
  fileId,
  ownerId,
  mediaType: "text/plain",
  sha256: `sha-${fileId}`,
  sizeBytes: 1 as never,
  createdAt: new Date(0),
  bytes: new Uint8Array([fileId.length]),
});

describe("#1620 AC1 read-through files", () => {
  it("AC1: a file a dry run saves is read back by the run and is not in production", async () => {
    const production = new ProductionFiles(new InMemoryDatabase());
    const through = new ReadThroughFileRepository(production);

    await through.save(file("f-1"));

    expect(await through.findBytes({ tenantId: "default", fileId: "f-1" })).toEqual(
      new Uint8Array([3]),
    );
    expect(await production.findBytes({ tenantId: "default", fileId: "f-1" })).toBeUndefined();
  });

  it("AC1: a production file is read through, its metadata too; the run's own wins", async () => {
    const production = new ProductionFiles(new InMemoryDatabase());
    await production.save(file("real"));
    const through = new ReadThroughFileRepository(production);
    await through.save(file("own"));
    const key = (fileId: string) => ({ tenantId: "default", fileId });

    expect(await through.findBytes(key("real"))).toEqual(new Uint8Array([4]));
    expect((await through.findMetadata(key("real")))?.fileId).toBe("real");
    expect((await through.findMetadata(key("own")))?.sha256).toBe("sha-own");
    expect(await through.findMetadata(key("own"))).not.toHaveProperty("bytes");
    expect(await through.findMetadata(key("none"))).toBeUndefined();
    expect(await through.findBytes(key("none"))).toBeUndefined();
    expect(await production.findMetadata(key("own"))).toBeUndefined();
  });

  it("AC1: ping, the completion mark and the sweeps touch nothing of production's", async () => {
    const production = new ProductionFiles(new InMemoryDatabase());
    await production.save(file("real"));
    const through = new ReadThroughFileRepository(production);

    await expect(through.ping()).resolves.toBeUndefined();
    await expect(through.markOwnerCompleted()).resolves.toBeUndefined();
    expect(await through.deleteExpired()).toBe(0);
    expect(await through.deleteOrphans()).toBe(0);
    expect((await production.findMetadata({ tenantId: "default", fileId: "real" }))?.fileId).toBe(
      "real",
    );
  });

  it("AC1: deleting an owner's files removes the run's own of that owner and tenant, never production's or another's", async () => {
    const production = new ProductionFiles(new InMemoryDatabase());
    await production.save(file("real"));
    const through = new ReadThroughFileRepository(production);
    await through.save(file("mine"));
    await through.save(file("theirs", "o-2"));
    await through.save(file("elsewhere", "o-1", "other"));

    await through.deleteByOwner({ tenantId: "default", ownerId: "o-1" });

    const has = async (fileId: string, tenantId = "default") =>
      (await through.findMetadata({ tenantId, fileId })) !== undefined;
    expect(await has("mine")).toBe(false);
    expect(await has("theirs")).toBe(true);
    expect(await has("elsewhere", "other")).toBe(true);
    expect(await has("real")).toBe(true);
  });

  it("AC1: deleteFile removes only the run's own matching file when the owner matches", async () => {
    const production = new ProductionFiles(new InMemoryDatabase());
    await production.save(file("real", "o-1"));
    const through = new ReadThroughFileRepository(production);
    await through.save(file("mine", "o-1"));
    await through.save(file("theirs", "o-2"));

    await through.deleteFile({ tenantId: "default", fileId: "mine", ownerId: "o-1" });
    await through.deleteFile({ tenantId: "default", fileId: "theirs", ownerId: "o-1" });
    await through.deleteFile({ tenantId: "default", fileId: "real", ownerId: "o-1" });
    await through.deleteFile({ tenantId: "default", fileId: "missing", ownerId: "o-1" });

    expect(await through.findMetadata({ tenantId: "default", fileId: "mine" })).toBeUndefined();
    expect((await through.findMetadata({ tenantId: "default", fileId: "theirs" }))?.fileId).toBe(
      "theirs",
    );
    expect((await production.findMetadata({ tenantId: "default", fileId: "real" }))?.fileId).toBe(
      "real",
    );
  });
});
