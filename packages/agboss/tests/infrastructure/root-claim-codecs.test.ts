/**
 * #1689: what a claim skips for a payload codec it cannot read — the unread root, and the later roots of its thread, which wait
 * behind it — and the claim's codecs from a payload codec and the clock.
 */
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { COLLECTED } from "../../src/infrastructure/fence-mark.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { levelKeyOf } from "../../src/infrastructure/in-memory-queue-levels.js";
import { ROOT_LEVEL } from "../../src/infrastructure/tenant-fairness.js";
import {
  isRootOver,
  notedInMemoryOver,
  sweptIn,
} from "../../src/infrastructure/in-memory-root-over.js";
import { parkedIn, unparkedIn } from "../../src/infrastructure/in-memory-root-queue-parked.js";
import {
  endedOfExperimentIn,
  queuedOfVariantsIn,
  releasedOfExperimentIn,
  releasedUnstartableIn,
} from "../../src/infrastructure/in-memory-root-queue-variants.js";
import {
  claimCodecsOf,
  isCodecBlocked,
  isQueuedBefore,
  skippedForCodecs,
} from "../../src/infrastructure/root-claim.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { PayloadCodec } from "../../src/storage/payload-codec.js";
import { ms } from "../../src/units/index.js";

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

describe("#1689: in-memory-root-over", () => {
  it("notedInMemoryOver guards endedToken, missing fence, held lease, and preserves existing leaseEndedAt", () => {
    const db = new InMemoryDatabase();
    const key = treeKeyOf("default", "r-over");
    const root = { tenantId: "default", executionId: "r-over" };
    db.executionIds.set("r-over", "r-over");
    db.rootTenants.set("r-over", "default");

    // already ended: returns early without touching treeFences
    db.treeEnds.set(key, { endedToken: 1 });
    db.treeFences.set(key, {});
    notedInMemoryOver(db, root, 5000);
    expect(db.treeFences.get(key)?.leaseEndedAt).toBeUndefined();

    // active lease still held: does not overwrite leaseEndedAt
    db.treeEnds.delete(key);
    db.treeFences.set(key, {});
    db.executionLeases.set(key, {
      lease: {
        tenantId: "default",
        rootExecutionId: "r-over",
        token: 2,
        holderInstanceId: "i-1",
        expiresAt: at(100),
        remaining: ms(0),
        takenOverFrom: undefined,
      },
      released: false,
    });
    notedInMemoryOver(db, root, 5000);
    expect(db.treeFences.get(key)?.leaseEndedAt).toBeUndefined();

    // no held lease and no existing leaseEndedAt: sets now
    db.executionLeases.delete(key);
    db.treeEnds.delete(key);
    db.treeFences.set(key, {});
    notedInMemoryOver(db, root, 5000);
    expect(db.treeFences.get(key)?.leaseEndedAt).toBe(5000);

    // existing leaseEndedAt preserved
    db.treeEnds.delete(key);
    db.treeFences.set(key, { leaseEndedAt: 1234 });
    notedInMemoryOver(db, root, 9999);
    expect(db.treeFences.get(key)?.leaseEndedAt).toBe(1234);

    // missing fence: does not throw or create fence
    const noFence = new InMemoryDatabase();
    notedInMemoryOver(noFence, { tenantId: "default", executionId: "r-nf" }, 5000);
    expect(noFence.treeFences.size).toBe(0);
  });

  it("isRootOver checks endedToken and collectedBy boundary against COLLECTED", () => {
    const db = new InMemoryDatabase();
    const key = treeKeyOf("default", "r-c");
    const root = { tenantId: "default", executionId: "r-c" };

    expect(isRootOver(db, root)).toBe(false);
    db.treeEnds.set(key, {});
    expect(isRootOver(db, root)).toBe(false);
    db.treeEnds.set(key, { collectedBy: COLLECTED - 1 });
    expect(isRootOver(db, root)).toBe(false);
    db.treeEnds.set(key, { collectedBy: COLLECTED });
    expect(isRootOver(db, root)).toBe(true);
    db.treeEnds.set(key, { collectedBy: COLLECTED + 1 });
    expect(isRootOver(db, root)).toBe(true);
    db.treeEnds.set(key, { endedToken: 1 });
    expect(isRootOver(db, root)).toBe(true);
  });

  it("sweptIn keeps resting paused roots without payload/key, and sweeps erased, orphan, or over roots", () => {
    const db = new InMemoryDatabase();
    const base = {
      status: ExecutionRecordStatus.Paused,
      endedAt: at(1),
      payload: '{"k":1}',
      payloadCodec: "gzip",
      idempotencyKeyDigest: "d-1",
      fingerprint: "f-1",
      idempotencyExpiresAt: at(2),
    };
    const restingKey = treeKeyOf("default", "resting");
    db.rootQueue.set(restingKey, row("resting", base));
    db.executionIds.set("resting", "resting");
    db.rootTenants.set("resting", "default");
    db.treeFences.set(restingKey, {});

    const erasedKey = treeKeyOf("default", "erased-p");
    db.rootQueue.set(erasedKey, row("erased-p", { ...base, erased: true }));
    db.executionIds.set("erased-p", "erased-p");
    db.rootTenants.set("erased-p", "default");
    db.treeFences.set(erasedKey, {});

    const noTreeKey = treeKeyOf("default", "no-tree");
    db.rootQueue.set(noTreeKey, row("no-tree", base));

    const overKey = treeKeyOf("default", "over-p");
    db.rootQueue.set(overKey, row("over-p", base));
    db.executionIds.set("over-p", "over-p");
    db.rootTenants.set("over-p", "default");
    db.treeFences.set(overKey, {});
    db.treeEnds.set(overKey, { endedToken: 1 });

    const swept = sweptIn(db, { cutoff: at(10), now: at(20) }, []);

    expect(swept).toBe(3);
    expect(db.rootQueue.get(erasedKey)).toBeUndefined();
    expect(db.rootQueue.get(noTreeKey)).toBeUndefined();
    expect(db.rootQueue.get(overKey)).toBeUndefined();
    expect(db.rootQueue.get(restingKey)).toMatchObject({
      payload: null,
      payloadCodec: undefined,
      idempotencyKeyDigest: undefined,
    });
    expect(db.treeEnds.get(erasedKey)?.endedToken).toBeDefined();
  });
});

describe("#1890: in-memory-root-queue-parked", () => {
  it("guards non-running, missing claimedAt, returns fairCharge to root level, and rejects missing unpark", () => {
    const db = new InMemoryDatabase();
    const key = treeKeyOf("t-1", "r-1");
    db.rootQueue.set(key, row("r-1", { tenantId: "t-1", status: ExecutionRecordStatus.Queued }));
    expect(parkedIn(db, { tenantId: "t-1", executionId: "r-1" }, at(1))).toBe(false);

    db.rootQueue.set(
      key,
      row("r-1", { tenantId: "t-1", status: ExecutionRecordStatus.Running, claimedAt: undefined }),
    );
    expect(parkedIn(db, { tenantId: "t-1", executionId: "r-1" }, at(1))).toBe(false);

    const rootKey = levelKeyOf(ROOT_LEVEL);
    db.queueLevels.set(rootKey, {
      systemTime: 0,
      updatedAt: at(1),
      tenants: new Map([["t-1", { virtualTime: 10, claimedTotal: 1, updatedAt: at(1) }]]),
    });
    db.rootQueue.set(
      key,
      row("r-1", {
        tenantId: "t-1",
        status: ExecutionRecordStatus.Running,
        claimedAt: at(10),
        fairCharge: 4,
      }),
    );
    expect(parkedIn(db, { tenantId: "t-1", executionId: "r-1" }, at(10))).toBe(true);
    expect(db.queueLevels.get(rootKey)?.tenants.get("t-1")?.virtualTime).toBe(6);

    expect(unparkedIn(db, { tenantId: "t-1", executionId: "missing" })).toBe(false);
    expect(unparkedIn(db, { tenantId: "t-1", executionId: "r-1" })).toBe(true);
    expect(unparkedIn(db, { tenantId: "t-1", executionId: "r-1" })).toBe(false);
  });
});

describe("#1665: in-memory-root-queue-variants", () => {
  it("releases shadows with notedInMemoryOver, wakes only when count > 0, and leaves parked pins", () => {
    const db = new InMemoryDatabase();
    let wakes = 0;
    db.rootQueueWatchers.add(() => {
      wakes += 1;
    });

    // nothing matches: must not wake
    expect(releasedOfExperimentIn(db, at(20), "none", undefined)).toBe(0);
    expect(wakes).toBe(0);

    const shadowKey = treeKeyOf("default", "shadow-1");
    db.executionIds.set("shadow-1", "shadow-1");
    db.rootTenants.set("shadow-1", "default");
    db.rootQueue.set(
      shadowKey,
      row("shadow-1", {
        experimentId: "exp-1",
        variantId: "v-1",
        isShadowDryRun: true,
        targetBuildId: "b-1",
      }),
    );
    const parkedPinKey = treeKeyOf("default", "pin-parked");
    db.rootQueue.set(
      parkedPinKey,
      row("pin-parked", {
        status: ExecutionRecordStatus.Paused,
        targetBuildId: "b-1",
        snapshotHash: "s-1",
        queuedAt: at(1),
      }),
    );

    expect(
      releasedUnstartableIn(
        db,
        at(20),
        { selfBuildId: "b-1", buildSequence: 1, entries: [] },
        at(10),
      ),
    ).toBe(0);
    expect(db.rootQueue.get(parkedPinKey)?.targetBuildId).toBe("b-1");

    expect(releasedOfExperimentIn(db, at(20), "exp-1", "v-1")).toBe(1);
    expect(wakes).toBe(1);
    expect(db.rootQueue.get(shadowKey)).toBeUndefined();
    expect(db.treeEnds.get(shadowKey)?.endedToken).toBeDefined();
  });

  it("groups and sorts queuedOfVariantsIn and endedOfExperimentIn", () => {
    const db = new InMemoryDatabase();
    db.rootQueue.set(
      treeKeyOf("default", "q-late"),
      row("q-late", { experimentId: "exp", variantId: "b", queuedAt: at(30) }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "q-early"),
      row("q-early", { experimentId: "exp", variantId: "b", queuedAt: at(10) }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "q-mid"),
      row("q-mid", { experimentId: "exp", variantId: "b", queuedAt: at(25) }),
    );
    const sameTimeFirst = at(20);
    const sameTimeSecond = at(20);
    db.rootQueue.set(
      treeKeyOf("default", "q-a"),
      row("q-a", { experimentId: "exp", variantId: "a", queuedAt: sameTimeFirst }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "q-a-tie"),
      row("q-a-tie", { experimentId: "exp", variantId: "a", queuedAt: sameTimeSecond }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "q-erased"),
      row("q-erased", { experimentId: "exp", variantId: "a", erased: true, queuedAt: at(1) }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "q-no-var"),
      row("q-no-var", { experimentId: "exp", variantId: undefined, queuedAt: at(1) }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "q-no-exp"),
      row("q-no-exp", { experimentId: undefined, variantId: "a", queuedAt: at(1) }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "q-run"),
      row("q-run", {
        experimentId: "exp",
        variantId: "a",
        status: ExecutionRecordStatus.Running,
        queuedAt: at(1),
      }),
    );

    const queued = queuedOfVariantsIn(db);
    expect(queued.map((q) => [q.variantId, q.queued, q.oldestQueuedAt.getTime()])).toStrictEqual([
      ["a", 2, at(20).getTime()],
      ["b", 3, at(10).getTime()],
    ]);
    expect(queued[0]?.oldestQueuedAt).toBe(sameTimeFirst);

    const h1 = new Date(Date.UTC(2026, 0, 5, 1, 0, 0));
    const h2 = new Date(Date.UTC(2026, 0, 5, 2, 0, 0));
    const endedBase = {
      status: ExecutionRecordStatus.Answered,
      claimedAt: at(1),
      experimentId: "exp",
    };
    db.rootQueue.set(
      treeKeyOf("default", "e-b"),
      row("e-b", { ...endedBase, variantId: "b", endedAt: h1 }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "e-a2"),
      row("e-a2", { ...endedBase, variantId: "a", endedAt: h2 }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "e-a1"),
      row("e-a1", { ...endedBase, variantId: "a", endedAt: h1 }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "e-erased"),
      row("e-erased", { ...endedBase, variantId: "a", endedAt: h1, erased: true }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "e-no-end"),
      row("e-no-end", { ...endedBase, variantId: "a", endedAt: undefined }),
    );
    db.rootQueue.set(
      treeKeyOf("default", "e-no-var"),
      row("e-no-var", { ...endedBase, variantId: undefined, endedAt: h1 }),
    );

    const ended = endedOfExperimentIn(db, "exp");
    expect(ended.map((e) => [e.variantId, e.hourStartMs, e.ended])).toStrictEqual([
      ["a", h1.getTime(), 1],
      ["a", h2.getTime(), 1],
      ["b", h1.getTime(), 1],
    ]);
  });
});
