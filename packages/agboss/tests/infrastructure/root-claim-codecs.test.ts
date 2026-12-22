/**
 * #1689: what a claim skips for a payload codec it cannot read — the unread root, and the later roots of its thread, which wait
 * behind it — and the claim's codecs from a payload codec and the clock.
 */
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import {
  claimCodecsOf,
  isCodecBlocked,
  isQueuedBefore,
  skippedForCodecs,
} from "../../src/infrastructure/root-claim.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { PayloadCodec } from "../../src/storage/payload-codec.js";

const at = (second: number): Date => new Date(Date.UTC(2026, 0, 5, 9, 0, second));

const row = (id: string, over: Partial<QueuedRootExecution> = {}): QueuedRootExecution => ({
  tenantId: "default",
  executionId: id,
  threadId: "t-a",
  workflow: "wf",
  start: "s",
  status: ExecutionRecordStatus.Queued,
  payload: "{}",
  tenantWeight: 1,
  queuedAt: at(10),
  ...over,
});

const codecs = (known: readonly string[], giveUp = 0) => ({ known, giveUpBefore: at(giveUp) });

describe("#1689: isCodecBlocked", () => {
  it("a root with no codec, one of a known codec and a claim with no codecs are never blocked", () => {
    expect(isCodecBlocked(row("r"), codecs(["zstd"]))).toBe(false);
    expect(isCodecBlocked(row("r", { payloadCodec: "zstd" }), codecs(["zstd"]))).toBe(false);
    expect(isCodecBlocked(row("r", { payloadCodec: "foreign-1" }), undefined)).toBe(false);
  });

  it("an unknown codec blocks within the wait, and not once the root was queued before the instant the wait ends", () => {
    const foreign = row("r", { payloadCodec: "foreign-1", queuedAt: at(10) });

    expect(isCodecBlocked(foreign, codecs(["zstd"], 9))).toBe(true);
    // queued exactly at the instant: still within the wait
    expect(isCodecBlocked(foreign, codecs(["zstd"], 10))).toBe(true);
    expect(isCodecBlocked(foreign, codecs(["zstd"], 11))).toBe(false);
  });
});

describe("#1689: isQueuedBefore", () => {
  it("by the time queued, then by the execution id", () => {
    expect(isQueuedBefore(row("b", { queuedAt: at(1) }), row("a", { queuedAt: at(2) }))).toBe(true);
    expect(isQueuedBefore(row("a", { queuedAt: at(2) }), row("b", { queuedAt: at(1) }))).toBe(
      false,
    );
    expect(isQueuedBefore(row("a"), row("b"))).toBe(true);
    expect(isQueuedBefore(row("b"), row("a"))).toBe(false);
    expect(isQueuedBefore(row("a"), row("a"))).toBe(false);
  });
});

describe("#1689: skippedForCodecs", () => {
  const foreign = (id: string, over: Partial<QueuedRootExecution> = {}) =>
    row(id, { payloadCodec: "foreign-1", ...over });

  it("the unread roots oldest first, and the later queued roots of their threads: not an earlier one, another thread's or tenant's", () => {
    const rows = [
      foreign("u-late", { queuedAt: at(20), threadId: "t-b" }),
      foreign("u-first", { queuedAt: at(10) }),
      row("behind", { queuedAt: at(11) }),
      row("v", { queuedAt: at(10) }),
      row("before", { queuedAt: at(9) }),
      row("other-thread", { queuedAt: at(12), threadId: "t-c" }),
      row("other-tenant", { queuedAt: at(12), tenantId: "acme" }),
    ];

    const { unread, waiting } = skippedForCodecs(rows, codecs(["zstd"]));

    expect(unread.map((one) => one.executionId)).toEqual(["u-first", "u-late"]);
    expect(waiting.map((one) => one.executionId).sort()).toEqual(["behind", "v"]);
  });

  it("a running, ended or erased root is not counted, and does not hold its thread", () => {
    const rows = [
      foreign("running", { status: ExecutionRecordStatus.Running }),
      foreign("erased", { erased: true }),
      row("later", { queuedAt: at(11) }),
    ];

    const { unread, waiting } = skippedForCodecs(rows, codecs(["zstd"]));

    expect(unread).toEqual([]);
    expect(waiting).toEqual([]);
  });

  it("an unread root is not also waiting behind another", () => {
    const rows = [foreign("u1", { queuedAt: at(1) }), foreign("u2", { queuedAt: at(2) })];

    const { unread, waiting } = skippedForCodecs(rows, codecs(["zstd"]));

    expect(unread).toHaveLength(2);
    expect(waiting).toEqual([]);
  });
});

describe("#1689: claimCodecsOf", () => {
  it("none without a payload codec; with one, the ids it reads and the clock's now less its wait", () => {
    const codec = new PayloadCodec(undefined, [], 5_000);
    const now = at(30);

    expect(claimCodecsOf(undefined, { now: () => now })).toBeUndefined();
    const claim = claimCodecsOf(codec, { now: () => now });
    expect(claim?.known).toEqual(codec.knownIds);
    expect(claim?.known).toEqual(expect.arrayContaining(["zstd", "gzip", "brotli", "deflate"]));
    expect(claim?.giveUpBefore).toEqual(new Date(now.getTime() - 5_000));
  });

  it("the codec reads the ids of its decoders and its own, and the codec id a stored payload names", async () => {
    const mine = { codecId: "mine-1", compress: gzipSync, decompress: gunzipSync };
    const codec = new PayloadCodec(mine, [], undefined);

    expect(codec.knownIds).toContain("mine-1");
    expect(codec.unknownWait).toBe(600_000);
    expect(codec.codecIdOf(Buffer.from('{"input":1}'))).toBeUndefined();
    const stored = await new PayloadCodec(mine).encode(Buffer.from("x".repeat(10_000)));
    expect(codec.codecIdOf(stored)).toBe("mine-1");
  });
});
