/**
 * #1689 (fail closed): a payload no worker could read is never a row every worker claims and puts back. At the ingress,
 * `app.enqueue` refuses one past the compressor's `maxDecompressedBytes` with `StoreError.PayloadTooLarge`, queuing and
 * leaving nothing. At the worker, a row an older build wrote (no limit then) that expands past it, or whose codec this build has
 * no decoder for, ends its root `failed` — recorded, the row `failed`, never claimed again.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import type { TestApp } from "../../src/testing/test-app.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { openedQueuedPayload, queuedPayloadOf } from "../../src/app/root-queue-payload.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { PayloadCompressor } from "../../src/storage/compression.js";
import { PayloadCodec } from "../../src/storage/payload-codec.js";
import { Compression } from "../../src/storage/zlib-codecs.js";
import { testWith } from "../../src/testing/index.js";
import { bytes, kilobytes, minutes, seconds } from "../../src/units/index.js";
import { compressingJobSearchApplication } from "./fixtures/root-worker.fixture.js";
import { replyWith } from "../../src/testing/index.js";
import {
  resetSeen,
  Searcher,
  SearchStart,
  seen,
  ShortlistDto,
} from "./fixtures/run-input.workflow.js";

vi.setConfig({ testTimeout: 20_000 });

beforeEach(resetSeen);

const INSTANCES = [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }] as const;
const BIG = { text: "find a job in a big city ".repeat(2_000), limit: 3 };

/** What this build reads with: zstd, the limit 8 KB. */
const strict = Compression.zstd({ minBytes: bytes(1), maxDecompressedBytes: kilobytes(8) });

/** What an older build wrote with: the same codec with no such limit (the default). */
const older = new PayloadCodec(Compression.zstd({ minBytes: bytes(1) }));

/** A codec of someone else's, which this build does not know. */
const foreign: PayloadCompressor = {
  codecId: "foreign-1",
  minBytes: bytes(1),
  compress: (plain) => Compression.gzip().compress(plain),
  decompress: (packed) => Compression.gzip().decompress(packed),
};

const appOf = () =>
  testWith(
    compressingJobSearchApplication({ on: "memory", isSealed: false, compression: strict }),
    { storage: "listed", instances: INSTANCES },
  );

describe("#1689: a payload past the limit is refused at the enqueue", () => {
  appOf()("StoreError.PayloadTooLarge, and nothing queued", async ({ apps }) => {
    const [ingress] = apps;
    if (ingress === undefined) throw new Error("an instance");

    const refused = await ingress
      .enqueue(SearchStart, BIG as never)
      .catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(StoreError.PayloadTooLarge);
    const queue = ingress.resolve(RootExecutionQueueRepository);
    expect(await queue.countByStatus()).toMatchObject({ queued: 0, running: 0 });
  });

  appOf()(
    "the blobs it offloaded are deleted for the root that was refused, in its tenant",
    async ({ apps }) => {
      const [ingress] = apps;
      if (ingress === undefined) throw new Error("an instance");
      await ingress.ready();
      const files = ingress.resolve(FileRepository);
      const deleted = vi.spyOn(files, "deleteByOwner");

      await ingress.enqueue(SearchStart, BIG as never).catch(() => undefined);

      expect(deleted).toHaveBeenCalledTimes(1);
      expect(deleted).toHaveBeenCalledWith({
        tenantId: "default",
        ownerId: expect.stringMatching(/^execution-/u),
      });
    },
  );
});

/** A row an older build wrote with no limit, past this build's. */
describe("#1689: a row past the limit, written by an older build", () => {
  appOf()("ends its root failed, recorded, and is never claimed again", async ({ apps, clock }) => {
    const [ingress, worker] = apps;
    if (ingress === undefined || worker === undefined) throw new Error("two instances");
    const real = await ingress.enqueue(SearchStart, { text: "find", limit: 3 } as never);
    const queue = ingress.resolve(RootExecutionQueueRepository);
    const row = await queue.findByTenantIdAndExecutionId("default", real.executionId);
    if (row?.payload == null) throw new Error("no row");
    const opened = await openedQueuedPayload(undefined, row, row.payload);
    if (opened === undefined) throw new Error("unreadable");
    expect(await queue.withdrawQueuedByExecutionId("default", real.executionId)).toBe(true);
    const payload = await queuedPayloadOf(undefined, row, { ...opened, input: BIG }, older);
    expect(payload.startsWith("agboss:cmp:v1:")).toBe(true);
    expect(await queue.enqueue({ ...row, payload, payloadCodec: "zstd" })).toMatchObject({
      kind: "enqueued",
    });

    await worker.ready();
    const records = worker.resolve(ExecutionRecordRepository);
    await clock.advance(seconds(31));
    await clock.advance(seconds(31));

    await expect
      .poll(
        async () => (await queue.findByTenantIdAndExecutionId("default", real.executionId))?.status,
        {
          timeout: 8000,
        },
      )
      .toBe("failed");
    expect((await records.findByTenantIdAndRunId("default", real.executionId))?.status).toBe(
      "failed",
    );
    await clock.advance(seconds(31));
    await clock.advance(seconds(31));
    expect(await queue.countByStatus()).toMatchObject({ queued: 0, running: 0 });
    expect(seen.actions).toHaveLength(0);
  });
});

/**
 * A row whose codec this build has no decoder for: with its codec named in the row header a worker skips it (and the later rows of
 * its thread) until the wait is over, then claims it and ends it `queue.codec-unknown`; a store that keeps no header leaves the
 * worker to meet it, which puts it back until the same instant.
 */
type Ingress = TestApp;

/** A root queued, then its row rewritten as a payload of the foreign codec — with its codec named in the header, or not. */
async function foreignRow(ingress: Ingress, isHeadered: boolean) {
  const real = await ingress.enqueue(SearchStart, { text: "find", limit: 3 } as never);
  const queue = ingress.resolve(RootExecutionQueueRepository);
  const row = await queue.findByTenantIdAndExecutionId("default", real.executionId);
  if (row?.payload == null) throw new Error("no row");
  const opened = await openedQueuedPayload(undefined, row, row.payload);
  if (opened === undefined) throw new Error("unreadable");
  expect(await queue.withdrawQueuedByExecutionId("default", real.executionId)).toBe(true);
  const payload = await queuedPayloadOf(
    undefined,
    row,
    { ...opened, input: BIG },
    new PayloadCodec(foreign),
  );
  await queue.enqueue({ ...row, payload, ...(isHeadered ? { payloadCodec: "foreign-1" } : {}) });
  return { queue, row, id: real.executionId };
}

const statusIn = async (queue: RootExecutionQueueRepository, id: string) =>
  (await queue.findByTenantIdAndExecutionId("default", id))?.status;

const waitForRoot = (queue: RootExecutionQueueRepository, id: string, status: string) =>
  expect.poll(() => statusIn(queue, id), { timeout: 8000 }).toBe(status);

/**
 * A row whose codec this build has no decoder for. With its codec named in the row header a worker skips it, and the later rows of
 * its thread, until the wait is over, then claims it and ends it `queue.codec-unknown`, and the thread goes on.
 */
describe("#1689: a row of a codec no worker reads, named in its header", () => {
  appOf()(
    "waits within the wait, the thread behind it with it, and past it ends failed with queue.codec-unknown",
    async ({ apps, clock, mockModel }) => {
      mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
      const [ingress, worker] = apps;
      if (ingress === undefined || worker === undefined) throw new Error("two instances");
      const { queue, row, id } = await foreignRow(ingress, true);
      // a later root of the same thread, which must not run past the unread one
      const behind = await ingress.enqueue(SearchStart, { text: "later", limit: 1 } as never, {
        threadId: row.threadId,
      });
      await worker.ready();
      const records = worker.resolve(ExecutionRecordRepository);

      await clock.advance(seconds(31));
      await clock.advance(seconds(31));

      expect(await statusIn(queue, id)).toBe("queued");
      expect(await statusIn(queue, behind.executionId)).toBe("queued");
      expect((await records.findByTenantIdAndRunId("default", id))?.status).toBe("queued");
      expect(seen.actions).toHaveLength(0);

      await clock.advance(minutes(11));

      await waitForRoot(queue, id, "failed");
      const failed = await records.findByTenantIdAndRunId("default", id);
      expect(failed?.status).toBe("failed");
      expect(failed?.stopReason).toContain("queue.codec-unknown");
      expect(failed?.stopReason).toContain("foreign-1");
      // the thread is free again: its later root runs
      await expect
        .poll(
          async () => (await records.findByTenantIdAndRunId("default", behind.executionId))?.status,
          {
            timeout: 8000,
          },
        )
        .toBe("answered");
      expect(seen.actions).toHaveLength(1);
    },
  );
});

/** A store that keeps no header: the worker meets the row, puts it back until the same instant, then ends it. */
describe("#1689: a row of a codec no worker reads, with no header", () => {
  appOf()(
    "is put back within the wait, and past it ends failed with queue.codec-unknown",
    async ({ apps, clock }) => {
      const [ingress, worker] = apps;
      if (ingress === undefined || worker === undefined) throw new Error("two instances");
      const { queue, id } = await foreignRow(ingress, false);
      await worker.ready();
      const records = worker.resolve(ExecutionRecordRepository);

      await clock.advance(seconds(31));
      await clock.advance(seconds(31));

      expect(await statusIn(queue, id)).toBe("queued");
      expect((await records.findByTenantIdAndRunId("default", id))?.status).toBe("queued");

      await clock.advance(minutes(11));

      await waitForRoot(queue, id, "failed");
      expect((await records.findByTenantIdAndRunId("default", id))?.stopReason).toContain(
        "queue.codec-unknown",
      );
      expect(seen.actions).toHaveLength(0);
    },
  );
});
