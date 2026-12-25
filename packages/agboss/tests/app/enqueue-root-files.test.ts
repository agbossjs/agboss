/**
 * #1609, PR review r3 S1: the inline files of a root the durable queue holds stay while it waits, however long, whether its record
 * was written or not: the orphan sweep asks the queue too, and deletes nothing on a look that failed. In-memory stores.
 */
import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { replyWith, testWith, type TestApp } from "../../src/testing/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import {
  ENQUEUE_IDEMPOTENCY_VARIABLE,
  ENQUEUE_PII_VARIABLE,
  enqueueApplication,
  EnqueueFiles,
  SealedMemoryStorage,
} from "./fixtures/enqueue.fixture.js";

beforeAll(() => {
  vi.stubEnv(ENQUEUE_PII_VARIABLE, "root-files-pii-key");
  vi.stubEnv(ENQUEUE_IDEMPOTENCY_VARIABLE, "root-files-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(() => {
  EnqueueFiles.reset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const built = enqueueApplication(SealedMemoryStorage);
const test = testWith(built.Application, {
  storage: "listed",
  instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }],
});

const bytes = Buffer.from("a".repeat(70 * 1024));
const INPUT = {
  note: "big",
  document: {
    mediaType: "text/plain",
    filename: "f.txt",
    inline: bytes.toString("base64"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.byteLength,
  },
};
const KEYED = { idempotencyKey: "order:1" };
const BLINK = "the store blinked";
const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });
const lost = () =>
  new StoreError.OutcomeUnknown({
    store: "TestStore",
    operation: "enqueue",
    source: StoreOutcomeSource.Transport,
    cause: new Error("connection reset"),
  });

/** The root paused in the queue as a pause leaves it that found no record to write; what lifts it. */
async function pausedInQueue(
  ingress: TestApp,
  { executionId, threadId }: { readonly executionId: string; readonly threadId: string },
) {
  const tree = { tenantId: "default", rootExecutionId: executionId };
  await ingress
    .resolve(ExecutionLeaseRepository)
    .requestPause(tree, { mode: InterruptMode.AfterStep });
  const queue = ingress.resolve(RootExecutionQueueRepository);
  expect(await queue.parkByTenantIdAndExecutionId("default", executionId)).toBe(true);
  return (worker: TestApp) => worker.unpause(threadId);
}

describe("#1609 S1: the files of a root that waits in the queue", () => {
  for (const [what, options, fault] of [
    ["its record written", {}, "none"],
    ["its record's write failed", {}, "record"],
    ["its thread's write failed, the retry under the key answered", KEYED, "thread"],
    ["its record's write failed, and it is paused in the queue (#1890)", {}, "parked"],
    ["its record's write failed, a look at the queue failing meanwhile", {}, "look"],
  ] as const)
    test(`${what}: kept past the orphans' age, and the worker reads them`, async ({
      apps,
      clock,
      mockModel,
    }) => {
      mockModel(built.Agent).thenReturn(replyWith("read"));
      const [ingress, worker] = apps;
      if (ingress === undefined || worker === undefined) throw new Error("two instances");
      await ingress.ready();
      const saved = vi.spyOn(EnqueueFiles.prototype, "save");
      const records = ingress.resolve(ExecutionRecordRepository);
      const enqueue = () => ingress.enqueue(built.Start, INPUT as never, options);
      if (["record", "look", "parked"].includes(fault))
        vi.spyOn(records, "appendIfRunAbsent").mockRejectedValueOnce(new Error(BLINK));
      if (fault === "thread") {
        vi.spyOn(records, "createThread").mockRejectedValueOnce(new Error(BLINK));
        await expect(enqueue()).rejects.toThrow(BLINK);
      }
      const root = await enqueue();
      const fileId = String(saved.mock.calls[0]?.[0].fileId);
      // a backlog, or no eligible build: the worker sweeps and claims nothing
      const queue = Object.getPrototypeOf(
        ingress.resolve(RootExecutionQueueRepository),
      ) as RootExecutionQueueRepository;
      const busy = vi.spyOn(queue, "claimNextQueued").mockResolvedValue(undefined);
      const looked = vi.spyOn(queue, "findByTenantIdAndExecutionId");
      if (fault === "look") looked.mockRejectedValue(new Error(BLINK));
      const lift = fault === "parked" ? await pausedInQueue(ingress, root) : undefined;
      await worker.ready();
      for (let at = 0; at < 71; at += 1) await clock.advance(seconds(30));

      const metadataOf = () =>
        ingress.resolve(FileRepository).findMetadata({ tenantId: "default", fileId });
      expect(await metadataOf()).toBeDefined();
      looked.mockRestore();
      busy.mockRestore();
      await lift?.(worker);
      await clock.advance(seconds(31));
      await poll(
        async () => (await records.findByTenantIdAndRunId("default", root.executionId))?.status,
      ).toBe("answered");
    });

  test("a root whose save never landed, refused: its files are still an orphan's, and go", async ({
    apps,
    clock,
  }) => {
    const [ingress, worker] = apps;
    if (ingress === undefined || worker === undefined) throw new Error("two instances");
    await ingress.ready();
    const saved = vi.spyOn(EnqueueFiles.prototype, "save");
    vi.spyOn(ingress.resolve(RootExecutionQueueRepository), "enqueue")
      .mockRejectedValueOnce(lost())
      .mockRejectedValueOnce(lost());
    await expect(ingress.enqueue(built.Start, INPUT as never)).rejects.toBeInstanceOf(
      StoreError.OutcomeUnknown,
    );
    const fileId = String(saved.mock.calls[0]?.[0].fileId);
    const metadataOf = () =>
      ingress.resolve(FileRepository).findMetadata({ tenantId: "default", fileId });
    expect(await metadataOf()).toBeDefined();

    await worker.ready();
    await clock.advance(minutes(31));
    await poll(async () => {
      await clock.advance(seconds(31));
      return metadataOf();
    }).toBeUndefined();
  });

  test("a replay of a root with no record writes the record too", async ({ apps }) => {
    const [ingress] = apps;
    if (ingress === undefined) throw new Error("an ingress");
    await ingress.ready();
    const records = ingress.resolve(ExecutionRecordRepository);
    vi.spyOn(records, "createThread").mockRejectedValueOnce(new Error(BLINK));
    await expect(ingress.enqueue(built.Start, INPUT as never, KEYED)).rejects.toThrow(BLINK);

    const root = await ingress.enqueue(built.Start, INPUT as never, KEYED);

    expect(root).toMatchObject({ deduplicated: true, status: "queued" });
    expect(await records.findByTenantIdAndRunId("default", root.executionId)).toMatchObject({
      status: "queued",
      threadId: root.threadId,
    });
  });
});
