/**
 * #1458: the edges of the framework's hold on both lease stores — in memory and SQLite — that the contract's
 * cases leave to the stores: the history row a raise and a lift write (once, at the store's time, none for a
 * repeat or a tree not held), a hold's epoch and build as every reader shows it, the listing's order, its
 * pages (the last page has no cursor even when it is full) and what a listing skips; and, on SQLite, the
 * rows no operation writes.
 */
import { describe, expect, it } from "vitest";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import { usd } from "../../src/units/index.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import type { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import {
  memoryStatusLog,
  sqliteStatusLog,
  StatusTrigger,
  ThreadStatus,
  type NewStatusTransition,
} from "../../src/turns/index.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;
const THREAD = { tenantId: "default", threadId: "thread-1" } as const;

const held = (threadId: string): NewStatusTransition => ({
  tenantId: "default",
  threadId,
  toStatus: ThreadStatus.Held,
  trigger: StatusTrigger.Hold,
});
const lifted = (threadId: string): NewStatusTransition => ({
  tenantId: "default",
  threadId,
  toStatus: ThreadStatus.Paused,
  trigger: StatusTrigger.LiftHold,
});

interface Kit {
  readonly leases: ExecutionLeaseRepository;
  readonly clock: VirtualClock;
  readonly history: (threadId: string) => readonly { toStatus: ThreadStatus; at: Date }[];
}

function memoryKit(): Kit {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const leases = new InMemoryExecutionLeaseRepository(
    storeClockOf(clock),
    applicationOn(":memory:"),
    database,
  );
  return {
    leases,
    clock,
    history: (threadId) =>
      memoryStatusLog(database.statusTransitions).historyOf({ tenantId: "default", threadId }),
  };
}

function sqliteKit(): Kit {
  const clock = new VirtualClock();
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  const leases = new SqliteExecutionLeaseRepository(
    connection,
    storeClockOf(clock),
    applicationOn(path),
  );
  return {
    leases,
    clock,
    history: (threadId) =>
      sqliteStatusLog(connection.database).historyOf({ tenantId: "default", threadId }),
  };
}

const KITS = [
  ["in memory", memoryKit],
  ["SQLite", sqliteKit],
] as const;

describe.each(KITS)("#1458: the hold's edges, %s", (_name, kitOf) => {
  it("a raise writes its history row once, at the store's time; a repeat, and a lift of a tree not held, write none; a lift writes its row at its time", async () => {
    const { leases, clock, history } = kitOf();
    const raisedAt = clock.now().getTime();

    await leases.raiseFrameworkHold(
      TREE,
      { reason: HoldReason.CheckpointUnreadable },
      held("thread-1"),
    );
    await clock.advance(seconds(5));
    await leases.raiseFrameworkHold(
      TREE,
      { reason: HoldReason.RequiredInputMissing },
      held("thread-2"),
    );
    await leases.clearFrameworkHold({ ...TREE, rootExecutionId: "root-2" }, lifted("thread-3"));
    expect(history("thread-1").map((row) => [row.toStatus, row.at.getTime()])).toEqual([
      [ThreadStatus.Held, raisedAt],
    ]);
    expect(history("thread-2")).toEqual([]);
    expect(history("thread-3")).toEqual([]);

    await clock.advance(seconds(5));
    await leases.clearFrameworkHold(TREE, lifted("thread-1"));
    await leases.clearFrameworkHold(TREE, lifted("thread-4"));

    expect(history("thread-1").map((row) => [row.toStatus, row.at.getTime()])).toEqual([
      [ThreadStatus.Held, raisedAt],
      [ThreadStatus.Paused, raisedAt + 10_000],
    ]);
    expect(history("thread-4")).toEqual([]);
  });

  it("a hold shows exactly its fields to every reader — the epoch of a second raise, a build only when one was given", async () => {
    const { leases, clock } = kitOf();
    const first = await leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "build-a",
    });
    expect(first).toStrictEqual({
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "build-a",
      heldAt: clock.now().getTime(),
      liftAt: null,
      holdEpoch: 1,
    });
    expect((await leases.pauseOf(TREE)).hold).toStrictEqual(first);
    expect((await leases.listFrameworkHolds({ limit: 5 })).items).toStrictEqual([
      { ...TREE, hold: first, nextActionAt: first.heldAt },
    ]);
    await leases.clearFrameworkHold(TREE);
    await clock.advance(seconds(1));

    const second = await leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.RequiredInputMissing,
    });

    const expected = {
      reason: HoldReason.RequiredInputMissing,
      heldAt: clock.now().getTime(),
      liftAt: null,
      holdEpoch: 2,
    };
    expect(second).toStrictEqual(expected);
    expect(
      await leases.raiseFrameworkHold(TREE, { reason: HoldReason.CheckpointUnreadable }),
    ).toStrictEqual(expected);
    expect((await leases.pauseOf(TREE)).hold).toStrictEqual(expected);
    expect((await leases.listFrameworkHolds({ limit: 5 })).items).toStrictEqual([
      { ...TREE, hold: expected, nextActionAt: expected.heldAt },
    ]);
  });

  it("the listing is ordered by (tenantId, rootExecutionId) whatever the order the holds were raised in; one page at a time follows the cursor; a full last page has no cursor; trees not held are skipped", async () => {
    const { leases } = kitOf();
    const order = [
      ["default", "c"],
      ["default", "a"],
      ["acme", "z"],
      ["acme", "b"],
      ["default", "b"],
    ] as const;
    for (const [tenantId, rootExecutionId] of order)
      await leases.raiseFrameworkHold(
        { tenantId, rootExecutionId },
        { reason: HoldReason.RequiredInputMissing },
      );
    await leases.raiseFrameworkHold(
      { tenantId: "zeta", rootExecutionId: "gone" },
      { reason: HoldReason.RequiredInputMissing },
    );
    await leases.clearFrameworkHold({ tenantId: "zeta", rootExecutionId: "gone" });
    await leases.requestPause(
      { tenantId: "aaa", rootExecutionId: "paused-only" },
      { mode: InterruptMode.Immediate, reason: "maintenance" },
    );

    const seen: string[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const got = await leases.listFrameworkHolds({ limit: 1, after });
      seen.push(...got.items.map((one) => `${one.tenantId}/${one.rootExecutionId}`));
      if (got.next === undefined) break;
      after = got.next;
    }

    expect(seen).toEqual(["acme/b", "acme/z", "default/a", "default/b", "default/c"]);
    const all = await leases.listFrameworkHolds({ limit: 5 });
    expect(all.items.map((one) => one.rootExecutionId)).toEqual(["b", "z", "a", "b", "c"]);
    expect(all.next).toBeUndefined();
    expect((await leases.listFrameworkHolds({ limit: 6 })).next).toBeUndefined();
    expect((await leases.listFrameworkHolds({ limit: 4 })).next).toBeDefined();
    expect(await leases.listFrameworkHolds({ limit: 0 })).toStrictEqual({ items: [] });
  });
});

describe("#1458: SQLite rows no operation of this build writes", () => {
  it("a row with a reason and no instant has no hold; one with an instant and a reason this build does not know has it, its word kept (#1851)", () => {
    const path = temporarySqlitePath();
    const connection = connectionTo(path);
    const leases = new SqliteExecutionLeaseRepository(
      connection,
      storeClockOf(new VirtualClock()),
      applicationOn(path),
    );
    const insert = connection.database.prepare(
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, hold_reason, held_at, hold_epoch) VALUES (?, ?, ?, ?, 1)",
    );
    insert.run("default", "no-instant", HoldReason.CheckpointUnreadable, null);
    insert.run("default", "unknown-reason", "a-reason-from-the-future", 5);

    return Promise.all([
      leases.pauseOf({ tenantId: "default", rootExecutionId: "no-instant" }),
      leases.pauseOf({ tenantId: "default", rootExecutionId: "unknown-reason" }),
    ]).then(([noInstant, unknownReason]) => {
      expect(noInstant.hold).toBeUndefined();
      expect(unknownReason.hold).toStrictEqual({
        reason: HoldReason.Unrecognised,
        recordedReason: "a-reason-from-the-future",
        heldAt: 5,
        liftAt: null,
        holdEpoch: 1,
      });
    });
  });
});

describe("#786: in-memory hold action planning and wake methods", () => {
  it("planHoldAction updates only a live hold at the matching epoch, and clearFrameworkHold deletes holdActionAt", async () => {
    const clock = new VirtualClock();
    const database = new InMemoryDatabase();
    const leases = new InMemoryExecutionLeaseRepository(
      storeClockOf(clock),
      applicationOn(":memory:"),
      database,
    );
    const key = treeKeyOf(TREE.tenantId, TREE.rootExecutionId);

    // no fence row yet: must not throw or create a row
    await leases.planHoldAction(TREE, { holdEpoch: 1, at: 100 });
    expect(database.treeFences.get(key)).toBeUndefined();

    // hold raised at epoch 1: wrong epoch leaves holdActionAt alone, matching epoch updates it
    const first = await leases.raiseFrameworkHold(TREE, { reason: HoldReason.NoCompatibleBuild });
    await leases.planHoldAction(TREE, { holdEpoch: 99, at: 500 });
    expect(database.treeFences.get(key)?.holdActionAt).toBe(first.heldAt);
    await leases.planHoldAction(TREE, { holdEpoch: first.holdEpoch, at: first.heldAt + 250 });
    expect(database.treeFences.get(key)?.holdActionAt).toBe(first.heldAt + 250);

    // lift latched: planHoldAction must not overwrite holdActionAt even for matching epoch
    await leases.latchHoldLift(TREE);
    await leases.planHoldAction(TREE, { holdEpoch: first.holdEpoch, at: first.heldAt + 999 });
    expect(database.treeFences.get(key)?.holdActionAt).toBe(first.heldAt + 250);

    // clearing removes holdActionAt; planning on a cleared fence row (no hold) must not throw
    await leases.clearFrameworkHold(TREE);
    expect(database.treeFences.get(key)?.holdActionAt).toBeUndefined();
    await leases.planHoldAction(TREE, { holdEpoch: first.holdEpoch, at: 42 });
    expect(database.treeFences.get(key)?.holdActionAt).toBeUndefined();
  });

  it("countDueHoldActions, wakeVersionOf, refuseWake, findWaitingRows, countRefusedWork, and sweepWakeRefusals delegate to the database", async () => {
    const clock = new VirtualClock();
    const database = new InMemoryDatabase();
    const app = applicationOn(":memory:");
    const storeClock = storeClockOf(clock);
    const leases = new InMemoryExecutionLeaseRepository(storeClock, app, database);
    const records = new InMemoryExecutionRecordRepository(clock, randomIdGenerator, database);
    const rootQueue = new InMemoryRootExecutionQueueRepository(storeClock, app, database);

    await records.createThread({
      tenantId: TREE.tenantId,
      workflow: "wf",
      threadId: THREAD.threadId,
      rootExecutionId: TREE.rootExecutionId,
    });
    await records.append({
      tenantId: TREE.tenantId,
      threadId: THREAD.threadId,
      runId: TREE.rootExecutionId,
      workflow: "wf",
      task: "task",
      replyWith: "",
      status: ExecutionRecordStatus.Running,
      stopReason: "",
      route: [],
      steps: [],
      costUsd: usd(0),
      promptVersion: "1",
      modelVersion: "1",
      replayOf: null,
      configVersion: "1.0.0",
      configHash: "hash",
    });

    const hold = await leases.raiseFrameworkHold(TREE, { reason: HoldReason.NoCompatibleBuild });
    expect(await leases.countDueHoldActions()).toBe(1);
    await leases.planHoldAction(TREE, { holdEpoch: hold.holdEpoch, at: hold.heldAt + 5_000 });
    expect(await leases.countDueHoldActions()).toBe(0);

    await rootQueue.enqueue({
      tenantId: TREE.tenantId,
      executionId: "queued-root-1",
      threadId: "th-q1",
      workflow: "wf",
      start: "start",
      status: ExecutionRecordStatus.Queued,
      payload: "{}",
      tenantWeight: 1,
      queuedAt: clock.now(),
    });
    const waiting = await leases.findWaitingRows(WakeRefusalKind.QueuedRoot, {
      query: {},
      limit: 10,
    });
    expect(waiting.items).toHaveLength(1);
    expect(waiting.items[0]?.rowId).toBe("queued-root-1");

    const row = {
      kind: WakeRefusalKind.Root,
      tenantId: TREE.tenantId,
      rowId: TREE.rootExecutionId,
    };
    const version = await leases.wakeVersionOf(row);
    expect(version).toBe("0");
    expect(
      await leases.refuseWake({
        ...row,
        rootExecutionId: TREE.rootExecutionId,
        application: app.name,
        version: version ?? "0",
        reason: WakeRefusalReason.Failed,
        wait: { first: seconds(60), most: seconds(60) },
      }),
    ).toBe(true);
    expect(await leases.countRefusedWork()).toEqual([
      { kind: WakeRefusalKind.Root, reason: WakeRefusalReason.Failed, count: 1 },
    ]);

    await leases.acquire(TREE.tenantId, TREE.rootExecutionId, seconds(30));
    expect(await leases.sweepWakeRefusals()).toBe(1);
  });
});
