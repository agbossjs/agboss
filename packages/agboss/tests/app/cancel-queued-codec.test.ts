/**
 * #1689: a queued root withdrawn before any record was written (`endedRecord`) reads the input of its payload for the task line
 * of the record it ends. A compressed payload reads with the application's codec; one whose codec the application has no
 * decoder for (or that expands past its limit) gives an empty input — a cancel needs none — and any other failure surfaces.
 */
import { describe, expect, it, vi } from "vitest";
import { endedRecord } from "../../src/app/cancel-queued-record.js";
import { queuedTurnOf } from "../../src/app/queued-record.js";
import { queuedPayloadOf } from "../../src/app/root-queue-payload.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { PayloadCodec } from "../../src/storage/payload-codec.js";
import { Compression } from "../../src/storage/zlib-codecs.js";
import { bytes, kilobytes } from "../../src/units/index.js";

vi.mock("../../src/app/queued-record.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/queued-record.js")>()),
  ensuredThread: vi.fn(() => Promise.resolve()),
  queuedTurnOf: vi.fn((_deps: unknown, root: { input: unknown }) =>
    Promise.resolve({ runId: "r-1", task: JSON.stringify(root.input) }),
  ),
}));

const NOW = new Date("2026-01-05T09:00:00Z");
const INPUT = { text: "find ".repeat(2_000), limit: 3 };
const CONTEXTS = { tenant: { tenantId: "default", weight: 1 }, execution: {} };

const rowOf = (payload: string | null): QueuedRootExecution => ({
  tenantId: "default",
  executionId: "r-1",
  threadId: "th-1",
  workflow: "wf",
  start: "wf-start",
  status: ExecutionRecordStatus.Queued,
  payload,
  tenantWeight: 1,
  queuedAt: NOW,
});

const depsOf = (codec: PayloadCodec | undefined) => {
  const turns = {
    findByTenantIdAndRunId: vi.fn(() => Promise.resolve(undefined)),
    appendIfRunAbsent: vi.fn((..._call: unknown[]) => Promise.resolve({ isNew: true })),
  };
  return { turns, deps: { turns, config: { name: "wf" }, steering: { seal: undefined, codec } } };
};

/** The input the record of a withdrawn row was written for. */
async function withdrawnInput(row: QueuedRootExecution, codec: PayloadCodec | undefined) {
  const { deps } = depsOf(codec);
  vi.mocked(queuedTurnOf).mockClear();
  await endedRecord(deps as never, row, {});
  return vi.mocked(queuedTurnOf).mock.calls[0]?.[1].input;
}

describe("#1689: the input a withdrawn queued root's record is written for", () => {
  const codec = new PayloadCodec(Compression.zstd({ minBytes: bytes(1) }));

  it("a compressed payload is expanded with the application's codec: the very input that was queued", async () => {
    const payload = await queuedPayloadOf(
      undefined,
      rowOf(null),
      { input: INPUT, contexts: CONTEXTS },
      codec,
    );

    expect(payload.startsWith("agboss:cmp:v1:zstd:")).toBe(true);
    expect(await withdrawnInput(rowOf(payload), codec)).toEqual(INPUT);
  });

  it("an unreadable payload, a missing one, and a payload no key opens give an empty input", async () => {
    expect(await withdrawnInput(rowOf(null), codec)).toEqual({});
    expect(await withdrawnInput(rowOf("not a payload"), codec)).toEqual({});
  });

  it("a codec the application has no decoder for, or a payload past its limit, gives an empty input: a cancel needs none", async () => {
    const custom = new PayloadCodec({
      codecId: "pack-1",
      minBytes: bytes(1),
      compress: (plain) => Compression.zstd().compress(plain),
      decompress: (packed) => Compression.zstd().decompress(packed),
    });
    const payload = await queuedPayloadOf(
      undefined,
      rowOf(null),
      { input: INPUT, contexts: CONTEXTS },
      custom,
    );
    const tooLarge = new PayloadCodec(Compression.zstd({ maxDecompressedBytes: kilobytes(1) }));
    const large = await queuedPayloadOf(
      undefined,
      rowOf(null),
      { input: INPUT, contexts: CONTEXTS },
      codec,
    );

    expect(await withdrawnInput(rowOf(payload), codec)).toEqual({});
    expect(await withdrawnInput(rowOf(large), tooLarge)).toEqual({});
  });

  it("any other failure is not swallowed", async () => {
    const failing = new PayloadCodec();
    vi.spyOn(failing, "decode").mockRejectedValue(new StoreError.OutcomeUnknown({} as never));
    const payload = await queuedPayloadOf(
      undefined,
      rowOf(null),
      { input: INPUT, contexts: CONTEXTS },
      codec,
    );

    await expect(withdrawnInput(rowOf(payload), failing)).rejects.toBeInstanceOf(
      StoreError.OutcomeUnknown,
    );
  });
});
