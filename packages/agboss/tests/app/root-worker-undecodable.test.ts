/**
 * #1689 (fail closed): a payload no worker could read is never a row every worker claims and puts back. At the ingress,
 * `app.enqueue` refuses one past the compressor's `maxDecompressedBytes` with `StoreError.PayloadTooLarge`, queuing and
 * leaving nothing. At the worker, a row an older build wrote (no limit then) that expands past it, or whose codec this build has
 * no decoder for, ends its root `failed` — recorded, the row `failed`, never claimed again.
 */
import { describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { openedQueuedPayload, queuedPayloadOf } from "../../src/app/root-queue-payload.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { PayloadCompressor } from "../../src/storage/compression.js";
import { PayloadCodec } from "../../src/storage/payload-codec.js";
import { Compression } from "../../src/storage/zlib-codecs.js";
import { testWith } from "../../src/testing/index.js";
import { bytes, kilobytes, seconds } from "../../src/units/index.js";
import { compressingJobSearchApplication } from "./fixtures/root-worker.fixture.js";
import { SearchStart, seen } from "./fixtures/run-input.workflow.js";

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
    {
      instances: INSTANCES,
    },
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
});

for (const [name, codec] of [
  ["a row an older build wrote with no limit, past this build's", older],
  ["a row whose codec this build has no decoder for", new PayloadCodec(foreign)],
] as const) {
  describe(`#1689: ${name}`, () => {
    appOf()(
      "ends its root failed, recorded, and is never claimed again",
      async ({ apps, clock }) => {
        const [ingress, worker] = apps;
        if (ingress === undefined || worker === undefined) throw new Error("two instances");
        const real = await ingress.enqueue(SearchStart, { text: "find", limit: 3 } as never);
        const queue = ingress.resolve(RootExecutionQueueRepository);
        const row = await queue.findByTenantIdAndExecutionId("default", real.executionId);
        if (row?.payload == null) throw new Error("no row");
        const opened = await openedQueuedPayload(undefined, row, row.payload);
        if (opened === undefined) throw new Error("unreadable");
        expect(await queue.withdrawQueuedByExecutionId("default", real.executionId)).toBe(true);
        const payload = await queuedPayloadOf(undefined, row, { ...opened, input: BIG }, codec);
        expect(payload.startsWith("agboss:cmp:v1:")).toBe(true);
        expect(await queue.enqueue({ ...row, payload })).toMatchObject({ kind: "enqueued" });

        await worker.ready();
        const records = worker.resolve(ExecutionRecordRepository);
        await clock.advance(seconds(31));
        await clock.advance(seconds(31));

        await expect
          .poll(
            async () =>
              (await queue.findByTenantIdAndExecutionId("default", real.executionId))?.status,
            {
              timeout: 8000,
            },
          )
          .toBe("failed");
        const record = await records.findByTenantIdAndRunId("default", real.executionId);
        expect(record?.status).toBe("failed");
        // a later look finds nothing to claim: it is not put back
        await clock.advance(seconds(31));
        await clock.advance(seconds(31));
        expect(await queue.countByStatus()).toMatchObject({ queued: 0, running: 0 });
        expect(seen.actions).toHaveLength(0);
      },
    );
  });
}
