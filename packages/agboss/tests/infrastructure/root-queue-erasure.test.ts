/**
 * #1614 AC4 (ADR-0037, ADR-0045): what an erasure of each scope does to the durable root queue, on the in-memory and the SQLite
 * store: a row with no business key is deleted, one with a key is tombstoned (no payload, `erased`) — and a tombstoned row that
 * was still queued or running ends `Cancelled`, so it never counts as waiting or running for ever. An ended row keeps its status.
 */
import { describe, expect, it, vi } from "vitest";
import { keysOf } from "../../src/app/erase-scope.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import {
  ErasureKind,
  type ErasableStore,
  type ErasureScope,
} from "../../src/infrastructure/execution-erasure.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { mayClaimRoot } from "../../src/infrastructure/root-claim.js";
import type { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { isSqliteImplementation } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

interface Stack {
  readonly leases: ExecutionLeaseRepository;
  readonly queue: RootExecutionQueueRepository & ErasableStore;
}

const context = applicationContextOf({
  name: "root-queue-erasure",
  version: "1.0.0",
  instanceId: "i-1",
  startedAt: new Date(0),
  profiles: ["test"],
});

function inMemoryStack(): Stack {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  return {
    leases: new InMemoryExecutionLeaseRepository(storeClockOf(clock), context, database),
    queue: new InMemoryRootExecutionQueueRepository(storeClockOf(clock), context, database),
  };
}

function sqliteStack(): Stack {
  const clock = new VirtualClock();
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  return {
    leases: new SqliteExecutionLeaseRepository(
      connection,
      storeClockOf(clock),
      applicationOn(path),
    ),
    queue: new SqliteRootExecutionQueueRepository(
      connection,
      storeClockOf(clock),
      applicationOn(path),
    ),
  };
}

/** The rows: by owner and thread, with and without a business key, in each status an erasure may find. */
const ROWS = [
  { id: "keyed-running", owner: "u-1", thread: "t-2", keyed: true, claim: true },
  {
    id: "keyed-answered",
    owner: "u-1",
    thread: "t-2",
    keyed: true,
    end: ExecutionRecordStatus.Answered,
  },
  { id: "plain-queued", owner: "u-1", thread: "t-1" },
  { id: "keyed-queued", owner: "u-1", thread: "t-1", keyed: true },
  { id: "plain-other-owner", owner: "u-2", thread: "t-3" },
  { id: "keyed-other-tenant", owner: "u-1", thread: "t-1", keyed: true, tenantId: "other" },
] as const;

async function seed(stack: Stack): Promise<void> {
  for (const [index, row] of ROWS.entries()) {
    const tenantId = "tenantId" in row ? row.tenantId : "default";
    await stack.leases.claimExecutionId({
      executionId: row.id,
      tenantId,
      ownerId: row.owner,
      threadId: row.thread,
    });
    await stack.queue.enqueue(
      queuedRoot(row.id, {
        tenantId,
        ownerId: row.owner,
        threadId: row.thread,
        payload: `{"input":"secret-${row.id}"}`,
        queuedAt: new Date(Date.UTC(2026, 0, 5, 9, 0, index)),
        ...("keyed" in row
          ? { idempotencyKeyDigest: `d-${row.id}`, fingerprint: `f-${row.id}` }
          : {}),
      }),
    );
  }
  // the claim takes the longest-waiting row: the order of the rows is the order of the claims
  for (const row of ROWS) {
    if (!("claim" in row) && !("end" in row)) continue;
    const claimed = await stack.queue.claimNextQueued();
    if (claimed === undefined) throw new Error("a row to claim");
    if ("end" in row)
      await stack.queue.completeByTenantIdAndExecutionId(
        claimed.tenantId,
        claimed.executionId,
        row.end,
      );
  }
}

const erasedBy = (stack: Stack, scope: ErasureScope) =>
  stack.queue.eraseData({ scope, keys: () => keysOf({ leases: stack.leases }, scope) });

const rowOf = (stack: Stack, id: string, tenantId = "default") =>
  stack.queue.findByTenantIdAndExecutionId(tenantId, id);

describe.each([
  ["in-memory", inMemoryStack],
  ["SQLite", sqliteStack],
] as const)("#1614: the root queue under an erasure of each scope (%s)", (_name, make) => {
  it("AC4: an owner's erasure deletes its unkeyed rows and tombstones the keyed ones, live ones ending Cancelled", async () => {
    const stack = make();
    await seed(stack);
    expect(await stack.queue.countByStatus()).toMatchObject({ running: 1, queued: 4 });

    const done = await erasedBy(stack, {
      kind: ErasureKind.Owner,
      tenantId: "default",
      ownerId: "u-1",
    });

    expect(done.erased).toStrictEqual({ root_execution_queue: 1 });
    expect(done.tombstoned).toStrictEqual({ root_execution_queue: 3 });
    expect(done.notSelected).toStrictEqual(["tenant_queue_state"]);
    expect(await rowOf(stack, "plain-queued")).toBeUndefined();
    for (const id of ["keyed-queued", "keyed-running", "keyed-answered"]) {
      const row = await rowOf(stack, id);
      expect(row, id).toMatchObject({ erased: true, payload: null });
      expect(row?.endedAt, id).toBeInstanceOf(Date);
    }
    expect((await rowOf(stack, "keyed-queued"))?.status).toBe("cancelled");
    expect((await rowOf(stack, "keyed-running"))?.status).toBe("cancelled");
    expect((await rowOf(stack, "keyed-answered"))?.status).toBe("answered");
    // another owner's and another tenant's rows are untouched
    expect(await rowOf(stack, "plain-other-owner")).toMatchObject({
      payload: `{"input":"secret-plain-other-owner"}`,
    });
    const untouched = await rowOf(stack, "keyed-other-tenant", "other");
    expect(untouched?.erased).toBeUndefined();
    expect(untouched?.payload).not.toBeNull();
    expect(await stack.queue.countByStatus()).toMatchObject({ queued: 2, running: 0 });
  });

  it("AC4: an erasure that is run again (a crashed one is) finds the same rows and leaves them as they were", async () => {
    const stack = make();
    await seed(stack);
    const owner = { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u-1" } as const;
    const first = await erasedBy(stack, owner);
    const before = await rowOf(stack, "keyed-queued");

    const again = await erasedBy(stack, owner);

    expect(again.tombstoned).toStrictEqual(first.tombstoned);
    expect(again.erased.root_execution_queue ?? 0).toBe(0);
    expect(await rowOf(stack, "keyed-queued")).toEqual(before);
  });

  it("AC4: a thread's erasure reaches its rows and no other, a tenant's all of its own", async () => {
    const stack = make();
    await seed(stack);

    await erasedBy(stack, { kind: ErasureKind.Thread, tenantId: "default", threadId: "t-3" });
    expect(await rowOf(stack, "plain-other-owner")).toBeUndefined();
    expect(await rowOf(stack, "plain-queued")).toBeDefined();

    await erasedBy(stack, { kind: ErasureKind.Tenant, tenantId: "default" });
    expect(await rowOf(stack, "plain-queued")).toBeUndefined();
    expect(await rowOf(stack, "keyed-other-tenant", "other")).toMatchObject({ status: "queued" });
    expect(await stack.queue.countByStatus()).toMatchObject({ running: 0, queued: 1 });
  });

  it("AC4: a tombstoned row is never claimed, and a replay of its key is refused as erased", async () => {
    const stack = make();
    await seed(stack);
    await erasedBy(stack, { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u-1" });

    expect(await stack.queue.claimNextQueued()).toMatchObject({ executionId: "plain-other-owner" });
    expect(await stack.queue.claimNextQueued()).toMatchObject({
      executionId: "keyed-other-tenant",
    });
    expect(await stack.queue.claimNextQueued()).toBeUndefined();
    const replay = await stack.queue.enqueue(
      queuedRoot("again", {
        ownerId: "u-1",
        threadId: "t-1",
        idempotencyKeyDigest: "d-keyed-queued",
        fingerprint: "f-keyed-queued",
      }),
    );
    expect(replay).toEqual({ kind: "erased" });
  });
  it("AC4: a root whose tree is erased is refused as erased, never queued, and a queued id is replayed unless its row was erased", async () => {
    const stack = make();
    await seed(stack);
    await stack.leases.markErased({
      tenantId: "default",
      rootExecutionId: "gone",
      threadId: "t-9",
      ownerId: "u-9",
    });

    const refused = await stack.queue.enqueue(
      queuedRoot("gone", { threadId: "t-9", ownerId: "u-9" }),
    );
    const again = await stack.queue.enqueue(
      queuedRoot("plain-queued", { ownerId: "u-1", threadId: "t-1" }),
    );
    await erasedBy(stack, { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u-1" });
    const tombstoned = await stack.queue.enqueue(
      queuedRoot("keyed-queued", { ownerId: "u-1", threadId: "t-1" }),
    );

    expect(refused).toEqual({ kind: "erased" });
    expect(await rowOf(stack, "gone")).toBeUndefined();
    expect(again).toMatchObject({ kind: "replayed", row: { executionId: "plain-queued" } });
    expect(tombstoned).toEqual({ kind: "erased" });
  });

  it("#1615: the slot of an erased tree is refused as erased from the mark on, its row not yet cleared; another tenant learns nothing of it", async () => {
    const stack = make();
    const slot = { scheduleSlotKey: "shop:daily:1767600000000" };
    await stack.queue.enqueue(queuedRoot("r-1", { ...slot, payload: '{"input":"secret"}' }));
    await stack.leases.markErased({
      tenantId: "default",
      rootExecutionId: "r-1",
      threadId: "thread-1",
      ownerId: undefined,
    });

    expect((await rowOf(stack, "r-1"))?.payload).toBe('{"input":"secret"}');
    expect(await stack.queue.enqueue(queuedRoot("r-2", slot))).toEqual({ kind: "erased" });
    expect(
      await stack.queue.enqueue(queuedRoot("r-3", { ...slot, tenantId: "other" })),
    ).toStrictEqual({ kind: "slot-taken", executionId: undefined });
  });

  it("clears ownerId and threadId when tombstoning a scheduled slot, keeps them on an idempotency-keyed row, and does not claim plain roots on enqueue", async () => {
    const stack = make();
    await stack.queue.enqueue(
      queuedRoot("slot-row", {
        ownerId: "u-1",
        threadId: "t-slot",
        scheduleSlotKey: "shop:daily:1767600000000",
      }),
    );
    await stack.queue.enqueue(
      queuedRoot("key-row", {
        ownerId: "u-1",
        threadId: "t-key",
        idempotencyKeyDigest: "digest-keep",
      }),
    );
    await erasedBy(stack, { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u-1" });
    expect(await rowOf(stack, "slot-row")).toMatchObject({
      ownerId: undefined,
      threadId: "",
      erased: true,
    });
    expect(await rowOf(stack, "key-row")).toMatchObject({
      ownerId: "u-1",
      threadId: "t-key",
      erased: true,
    });

    await stack.queue.enqueue(queuedRoot("plain-unclaimed", { ownerId: "u-2", threadId: "t-2" }));
    expect(
      await stack.leases.claimExecutionId({
        executionId: "plain-unclaimed",
        tenantId: "default",
        ownerId: "u-2",
        threadId: "t-2",
      }),
    ).toBe(true);
  });
});

describe("#1614 AC4: a queued row marked erased is not claimable (in-memory)", () => {
  it("AC4: the claim skips it", async () => {
    const clock = new VirtualClock();
    const database = new InMemoryDatabase();
    const queue = new InMemoryRootExecutionQueueRepository(storeClockOf(clock), context, database);
    await queue.enqueue(queuedRoot("r-1"));
    const entry = [...database.rootQueue][0];
    if (entry === undefined) throw new Error("a queued row");
    database.rootQueue.set(entry[0], { ...entry[1], erased: true });

    expect(await queue.claimNextQueued()).toBeUndefined();
  });
});

describe("#1614 AC1: the in-memory queue's rows and instances", () => {
  it("AC1: a worker view of the queue claims as its own instance", async () => {
    const database = new InMemoryDatabase();
    const queue = new InMemoryRootExecutionQueueRepository(
      storeClockOf(new VirtualClock()),
      context,
      database,
    );
    const other = queue.asWorker("instance-2");
    await queue.enqueue(queuedRoot("r-1"));

    const claimed = await other.claimNextQueued();

    expect(claimed).toMatchObject({ executionId: "r-1", instanceId: "instance-2" });
    expect(
      await other.completeByTenantIdAndExecutionId("default", "r-1", "answered" as never),
    ).toBe(true);
  });

  it("AC1: a running row with no claim time is no claim: it is neither put back nor ended as one", async () => {
    const database = new InMemoryDatabase();
    const queue = new InMemoryRootExecutionQueueRepository(
      storeClockOf(new VirtualClock()),
      context,
      database,
    );
    await queue.enqueue(queuedRoot("r-1"));
    await queue.claimNextQueued();
    const entry = [...database.rootQueue][0];
    if (entry === undefined) throw new Error("a claimed row");
    database.rootQueue.set(entry[0], { ...entry[1], claimedAt: undefined });

    expect(await queue.requeueIfClaimed("default", "r-1", new Date(0))).toBe(false);
    expect(await queue.completeIfClaimed("default", "r-1", new Date(0), "answered" as never)).toBe(
      false,
    );
  });
});

describe("#1614 AC1: the SQLite queue is a SQLite implementation", () => {
  it("AC1: it keeps nothing outside its file, so a gate of the connection's lifetime covers it", () => {
    const stack = sqliteStack();

    expect(isSqliteImplementation(stack.queue)).toBe(true);
    expect(isSqliteImplementation(inMemoryStack().queue)).toBe(false);
  });
});

describe("#1616, #1665, #1890: root queue metadata, erased slots, parking, and retention", () => {
  it("declares claimsFairly and store descriptor on both repositories", () => {
    expect(InMemoryRootExecutionQueueRepository.claimsFairly).toBe(true);
    expect(InMemoryRootExecutionQueueRepository.store).toStrictEqual({ backend: "in-memory" });
    expect(SqliteRootExecutionQueueRepository.claimsFairly).toBe(true);
    expect(SqliteRootExecutionQueueRepository.store).toStrictEqual({ backend: "sqlite" });
  });

  it("in-memory deleteExpiredBefore defaults kept to empty", async () => {
    const database = new InMemoryDatabase();
    const queue = new InMemoryRootExecutionQueueRepository(
      storeClockOf(new VirtualClock()),
      context,
      database,
    );
    await queue.enqueue(queuedRoot("exp-1", { queuedAt: new Date(1000) }));
    await queue.enqueue(
      queuedRoot("undefined", { tenantId: "undefined", queuedAt: new Date(1000) }),
    );
    await queue.claimNextQueued();
    await queue.completeByTenantIdAndExecutionId(
      "default",
      "exp-1",
      ExecutionRecordStatus.Answered,
    );
    await queue.claimNextQueued();
    await queue.completeByTenantIdAndExecutionId(
      "undefined",
      "undefined",
      ExecutionRecordStatus.Answered,
    );

    expect(await queue.deleteExpiredBefore(new Date(Date.now() + 86_400_000))).toBe(2);
    expect(await queue.findByTenantIdAndExecutionId("default", "exp-1")).toBeUndefined();
    expect(await queue.findByTenantIdAndExecutionId("undefined", "undefined")).toBeUndefined();
  });

  it("in-memory markWaitingForChildren wakes watchers only when marked and waiting", async () => {
    const database = new InMemoryDatabase();
    const queue = new InMemoryRootExecutionQueueRepository(
      storeClockOf(new VirtualClock()),
      context,
      database,
    );
    const woken = vi.fn();
    const watch = await queue.watchQueued(woken);
    try {
      await queue.enqueue(queuedRoot("w-1"));
      await queue.claimNextQueued();
      woken.mockClear();

      expect(await queue.markWaitingForChildren("default", "w-1", false, 2)).toBe(true);
      expect(woken).not.toHaveBeenCalled();

      // stale lease token is not marked, so waiting=true does not wake watchers
      expect(await queue.markWaitingForChildren("default", "w-1", true, 1)).toBe(false);
      expect(woken).not.toHaveBeenCalled();

      expect(await queue.markWaitingForChildren("default", "w-1", true, 3)).toBe(true);
      expect(woken).toHaveBeenCalledTimes(1);
    } finally {
      await watch.close();
    }
  });

  it("mayClaimRoot does not consult withoutProfiles when targetProfile is undefined", () => {
    const includes = vi.fn(() => true);
    const withoutProfiles = Object.assign([] as string[], { includes });
    expect(
      mayClaimRoot(queuedRoot("p-1", { targetProfile: undefined }), {
        buildSequence: 1,
        entries: [],
        withoutProfiles,
      }),
    ).toBe(true);
    expect(includes).not.toHaveBeenCalled();
  });

  it("returns erased for a schedule slot whose row is marked erased directly (in-memory and SQLite)", async () => {
    const memDb = new InMemoryDatabase();
    const memQueue = new InMemoryRootExecutionQueueRepository(
      storeClockOf(new VirtualClock()),
      context,
      memDb,
    );
    await memQueue.enqueue(queuedRoot("slot-1", { scheduleSlotKey: "slot:1" }));
    const memKey = treeKeyOf("default", "slot-1");
    const memStored = memDb.rootQueue.get(memKey);
    if (memStored === undefined) throw new Error("expected slot-1");
    memDb.rootQueue.set(memKey, { ...memStored, erased: true });
    expect(
      await memQueue.enqueue(queuedRoot("slot-2", { scheduleSlotKey: "slot:1" })),
    ).toStrictEqual({ kind: "erased" });
    // non-erased slot still reports slot-taken
    await memQueue.enqueue(queuedRoot("slot-3", { scheduleSlotKey: "slot:2" }));
    expect(
      await memQueue.enqueue(queuedRoot("slot-4", { scheduleSlotKey: "slot:2" })),
    ).toMatchObject({ kind: "slot-taken" });

    const clock = new VirtualClock();
    const path = temporarySqlitePath();
    const connection = connectionTo(path);
    const sqlQueue = new SqliteRootExecutionQueueRepository(
      connection,
      storeClockOf(clock),
      applicationOn(path),
    );
    await sqlQueue.enqueue(queuedRoot("slot-1", { scheduleSlotKey: "slot:1" }));
    connection.database
      .prepare("UPDATE root_execution_queue SET erased = 1 WHERE execution_id = 'slot-1'")
      .run();
    expect(
      await sqlQueue.enqueue(queuedRoot("slot-2", { scheduleSlotKey: "slot:1" })),
    ).toStrictEqual({ kind: "erased" });
    await sqlQueue.enqueue(queuedRoot("slot-3", { scheduleSlotKey: "slot:2" }));
    expect(
      await sqlQueue.enqueue(queuedRoot("slot-4", { scheduleSlotKey: "slot:2" })),
    ).toMatchObject({ kind: "slot-taken" });
  });

  it("SQLite parking a claimed root gives back fairCharge, omitted withoutProfiles claims Stryker sentinel, releaseUnstartablePins skips parked, and retention prunes tenant state", async () => {
    const clock = new VirtualClock();
    const path = temporarySqlitePath();
    const connection = connectionTo(path);
    const queue = new SqliteRootExecutionQueueRepository(
      connection,
      storeClockOf(clock),
      applicationOn(path),
    );
    const fairness = { strategy: QueueBalancingStrategy.TenantWeighted };
    await queue.enqueue(
      queuedRoot("r-park", {
        tenantId: "t-p",
        targetProfile: "Stryker was here",
        queuedAt: new Date(1000),
      }),
    );
    const claimed = await queue.claimNextQueued(
      { buildSequence: 1, entries: [] },
      undefined,
      fairness,
    );
    expect(claimed?.executionId).toBe("r-park");
    expect(claimed?.claimedAt).toBeDefined();
    const readVt = (): number => {
      const row = connection.database
        .prepare("SELECT virtual_time FROM tenant_queue_state WHERE tenant_id = 't-p'")
        .get();
      if (row === undefined || typeof row.virtual_time !== "number")
        throw new Error("expected tenant_queue_state row");
      return row.virtual_time;
    };
    const vtBefore = readVt();
    expect(vtBefore).toBeGreaterThan(0);
    expect(await queue.parkByTenantIdAndExecutionId("t-p", "r-park", claimed?.claimedAt)).toBe(
      true,
    );
    expect(readVt()).toBe(0);

    // releaseUnstartablePins leaves parked rows untouched (includeParked defaults to false)
    await queue.enqueue(
      queuedRoot("r-pin", {
        tenantId: "t-pin",
        targetBuildId: "b-1",
        snapshotHash: "snap-1",
        workflow: "wf",
        start: "st",
        queuedAt: new Date(1000),
      }),
    );
    expect(await queue.parkByTenantIdAndExecutionId("t-pin", "r-pin")).toBe(true);
    expect(
      await queue.releaseUnstartablePins(
        { selfBuildId: "b-1", buildSequence: 1, entries: [] },
        new Date(5000),
      ),
    ).toBe(0);
    expect((await queue.findByTenantIdAndExecutionId("t-pin", "r-pin"))?.targetBuildId).toBe("b-1");

    // deleteExpiredBefore prunes stale tenant_queue_state rows
    connection.database
      .prepare(
        "INSERT OR REPLACE INTO tenant_queue_state (tenant_id, virtual_time, updated_at, queue, depth) VALUES ('t-old', 0, 100, 'root', 0)",
      )
      .run();
    await queue.deleteExpiredBefore(new Date(5000), []);
    expect(
      connection.database
        .prepare("SELECT tenant_id FROM tenant_queue_state WHERE tenant_id = 't-old'")
        .get(),
    ).toBeUndefined();
  });

  it("refuses a shadow whose source fence row is blocked by owner or thread erasure, and queues one with no source fence row or ownerId", async () => {
    const stack = inMemoryStack();
    const database = new InMemoryDatabase();
    const clock = storeClockOf(new VirtualClock());
    const leases = new InMemoryExecutionLeaseRepository(clock, context, database);
    const queue = new InMemoryRootExecutionQueueRepository(clock, context, database);

    // seed a source tree whose fence carries ownerId and threadId
    await leases.claimExecutionId({
      executionId: "src-owner",
      tenantId: "default",
      ownerId: "blocked-owner",
      threadId: "t-other",
    });
    await leases.openErasure({
      jobId: "job-owner",
      selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "blocked-owner" },
      options: "{}",
    });
    expect(
      await queue.enqueue(
        queuedRoot("shadow-owner", {
          sourceExecutionId: "src-owner",
          ownerId: "unblocked-owner",
          threadId: "unblocked-thread",
        }),
      ),
    ).toStrictEqual({ kind: "erased" });

    // also test blocking strictly by the fence's threadId
    await leases.claimExecutionId({
      executionId: "src-thread",
      tenantId: "default",
      ownerId: "unblocked-owner",
      threadId: "blocked-thread",
    });
    await leases.openErasure({
      jobId: "job-thread",
      selector: { kind: ErasureKind.Thread, tenantId: "default", threadId: "blocked-thread" },
      options: "{}",
    });
    expect(
      await queue.enqueue(
        queuedRoot("shadow-thread", {
          sourceExecutionId: "src-thread",
          ownerId: "unblocked-owner",
          threadId: "unblocked-thread",
        }),
      ),
    ).toStrictEqual({ kind: "erased" });

    // shadow referencing a source with no fence row and no ownerId still queues cleanly
    expect(
      await queue.enqueue(
        queuedRoot("shadow-no-fence", {
          sourceExecutionId: "missing-source",
          ownerId: undefined,
          threadId: "unblocked-thread",
        }),
      ),
    ).toMatchObject({
      kind: "enqueued",
      row: { executionId: "shadow-no-fence", ownerId: undefined },
    });
    // keep unused variable check clean
    expect(stack.queue).toBeDefined();
  });
});
