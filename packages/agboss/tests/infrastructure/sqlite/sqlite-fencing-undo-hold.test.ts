import { describe, expect, it, vi } from "vitest";
import { ExecutionPauseFencedError } from "../../../src/app/lease-stopped.js";
import { InterruptMode } from "../../../src/app/interrupt-types.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { ValidationError } from "../../../src/core/error-families/effect-errors.js";
import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import { HoldReason } from "../../../src/infrastructure/execution-hold.js";
import {
  BeginUndoAnswer,
  UndoScope,
  UndoState,
} from "../../../src/infrastructure/execution-undo.js";
import { COLLECTED } from "../../../src/infrastructure/fence-mark.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { pausedOn } from "../../../src/infrastructure/sqlite/sqlite-pause.js";
import { SqliteRootExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import {
  markedStopRequested,
  sqliteEndGuardOf,
  stopRequestedOn,
} from "../../../src/infrastructure/sqlite/sqlite-stop.js";
import { sqliteUndoFenceOf, UndosColumn } from "../../../src/infrastructure/sqlite/sqlite-undo.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../../src/infrastructure/wake-refusals.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record-status.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { hours, seconds, usd } from "../../../src/units/index.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;
const CHILD = { tenantId: "default", rootExecutionId: "child-1" } as const;

function setup() {
  const clock = new VirtualClock();
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  const app = applicationOn(path);
  const storeClock = storeClockOf(clock);
  return {
    clock,
    connection,
    leases: new SqliteExecutionLeaseRepository(connection, storeClock, app),
    records: new SqliteExecutionRecordRepository(connection, clock, app, randomIdGenerator),
    roots: new SqliteRootExecutionQueueRepository(connection, storeClock, app),
  };
}

const held = async (
  leases: SqliteExecutionLeaseRepository,
  tree: { readonly tenantId: string; readonly rootExecutionId: string } = TREE,
) => {
  const lease = await leases.acquire(tree.tenantId, tree.rootExecutionId, hours(1));
  if (lease === undefined) throw new Error("expected lease");
  return lease;
};

const leaseOf = (lease: {
  readonly rootExecutionId: string;
  readonly token: number;
  readonly holderInstanceId: string;
}) => ({
  leaseExecutionId: lease.rootExecutionId,
  token: lease.token,
  holderInstanceId: lease.holderInstanceId,
});

const erase = (connection: ReturnType<typeof setup>["connection"], tree = TREE) => {
  connection.database
    .prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at) VALUES (?, ?, 1)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET erased_at = 1`,
    )
    .run(tree.tenantId, tree.rootExecutionId);
};

describe("sqlite-framework-hold, sqlite-hold-leases and sqlite-pause", () => {
  it("latchHoldLift and clearFrameworkHold with an epoch on a tree with no hold do not throw", async () => {
    const { leases } = setup();
    await expect(leases.latchHoldLift(TREE, 1)).resolves.toBeUndefined();
    await expect(leases.clearFrameworkHold(TREE, undefined, 1)).resolves.toBeUndefined();
  });

  it("planHoldAction persists hold_action_at for the matching unlifted epoch and drives countDueHoldActions", async () => {
    const { clock, leases, records } = setup();
    const threadId = await records.createThread({ workflow: "wf", tenantId: TREE.tenantId });
    await records.append({
      runId: TREE.rootExecutionId,
      threadId,
      tenantId: TREE.tenantId,
      workflow: "wf",
      task: "t",
      replyWith: "r",
      status: "paused",
      stopReason: "",
      route: [],
      steps: [],
      costUsd: usd(0),
      promptVersion: "p",
      modelVersion: "m",
      replayOf: null,
      configVersion: null,
      configHash: null,
    });
    const hold = await leases.raiseFrameworkHold(TREE, { reason: HoldReason.RequiredInputMissing });
    const now = clock.now().getTime();
    const later = now + 10_000;

    expect(await leases.countDueHoldActions()).toBe(1);
    await leases.planHoldAction(TREE, { holdEpoch: hold.holdEpoch + 1, at: later });
    expect((await leases.listFrameworkHolds({ limit: 5 })).items[0]?.nextActionAt).toBe(now);

    await leases.planHoldAction(TREE, { holdEpoch: hold.holdEpoch, at: later });
    expect((await leases.listFrameworkHolds({ limit: 5 })).items[0]?.nextActionAt).toBe(later);
    expect(await leases.countDueHoldActions()).toBe(0);
    await clock.advance(seconds(10));
    expect(await leases.countDueHoldActions()).toBe(1);
  });

  it("wakeVersionOf, refuseWake, findWaitingRows, countRefusedWork and sweepWakeRefusals work on SQLite", async () => {
    const { leases, roots } = setup();
    expect(
      await leases.wakeVersionOf({
        kind: WakeRefusalKind.Root,
        tenantId: TREE.tenantId,
        rowId: TREE.rootExecutionId,
      }),
    ).toBe("0");

    const lease = await held(leases);
    const row = {
      kind: WakeRefusalKind.Root,
      tenantId: TREE.tenantId,
      rowId: TREE.rootExecutionId,
    } as const;
    expect(await leases.wakeVersionOf(row)).toBe("1");

    const refusal = {
      ...row,
      rootExecutionId: TREE.rootExecutionId,
      application: "app",
      version: "1",
      reason: WakeRefusalReason.Incompatible,
      wait: { first: seconds(10), most: seconds(60) },
    };
    expect(await leases.refuseWake({ ...refusal, version: "99" })).toBe(false);
    expect(await leases.refuseWake(refusal)).toBe(true);
    expect(await leases.countRefusedWork()).toEqual([
      { kind: WakeRefusalKind.Root, reason: WakeRefusalReason.Incompatible, count: 1 },
    ]);

    expect(
      await leases.findWaitingRows(WakeRefusalKind.QueuedRoot, { query: {}, limit: 10 }),
    ).toStrictEqual({ items: [] });
    await roots.enqueue({
      tenantId: TREE.tenantId,
      executionId: "queued-1",
      threadId: "th-queued-1",
      workflow: "wf",
      start: "start",
      status: ExecutionRecordStatus.Queued,
      payload: "{}",
      tenantWeight: 1,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const page = await leases.findWaitingRows(WakeRefusalKind.QueuedRoot, { query: {}, limit: 10 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.rowId).toBe("queued-1");

    await leases.reclaim(lease, hours(1));
    expect(await leases.sweepWakeRefusals()).toBe(1);
    expect(await leases.sweepWakeRefusals()).toBe(0);
  });

  it("pauseMarksOf ignores a row with held_at and no hold_reason, and requestPause names itself on bad mode", async () => {
    const { connection, leases } = setup();
    connection.database
      .prepare(
        "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, hold_reason, held_at, hold_epoch) VALUES (?, ?, NULL, 5, 1)",
      )
      .run(TREE.tenantId, "no-reason");

    expect(
      (await leases.pauseOf({ tenantId: TREE.tenantId, rootExecutionId: "no-reason" })).hold,
    ).toBeUndefined();
    expect(() => {
      pausedOn(connection, TREE, { request: { mode: "bogus" as never }, now: 0 });
    }).toThrow(ValidationError.DtoInvalid);
    expect(() => {
      pausedOn(connection, TREE, { request: { mode: "bogus" as never }, now: 0 });
    }).toThrow(/requestPause/);
  });
});

describe("sqlite-stop", () => {
  it("returns true for a collected tree, for first stop, and for repeated stop; sets is_held_stop only when held", async () => {
    const { connection, leases } = setup();
    connection.database
      .prepare(
        "INSERT INTO execution_ids (execution_id, tenant_id, root_execution_id, fence_collected) VALUES (?, ?, ?, ?)",
      )
      .run("collected", TREE.tenantId, "collected", COLLECTED);
    expect(
      markedStopRequested(
        connection.database,
        { tenantId: TREE.tenantId, rootExecutionId: "collected" },
        {
          mode: InterruptMode.AfterStep,
          now: 1,
        },
      ),
    ).toBe(true);

    expect(await leases.requestStop(TREE, InterruptMode.AfterStep)).toBe(true);
    expect(await leases.requestStop(TREE, InterruptMode.AfterStep)).toBe(true);
    const unheld = connection.database
      .prepare(
        "SELECT is_held_stop FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?",
      )
      .get(TREE.tenantId, TREE.rootExecutionId) as { is_held_stop: number };
    expect(unheld.is_held_stop).toBe(0);

    const heldTree = { tenantId: TREE.tenantId, rootExecutionId: "held-stop" };
    await leases.raiseFrameworkHold(heldTree, { reason: HoldReason.RequiredInputMissing });
    expect(await leases.requestStop(heldTree, InterruptMode.Immediate)).toBe(true);
    const heldRow = connection.database
      .prepare(
        "SELECT is_held_stop FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?",
      )
      .get(heldTree.tenantId, heldTree.rootExecutionId) as { is_held_stop: number };
    expect(heldRow.is_held_stop).toBe(1);
    expect(await leases.requestStop(heldTree, InterruptMode.AfterStep)).toBe(true);
  });

  it("refuses stop when a whole-tree undo has begun and names requestStop on invalid mode", async () => {
    const { connection, leases } = setup();
    const lease = await held(leases);
    expect(
      await leases.beginUndo(TREE, leaseOf(lease), { undoId: "u-tree", scope: UndoScope.Tree }),
    ).toBe(BeginUndoAnswer.Begun);
    expect(await leases.requestStop(TREE, InterruptMode.Immediate)).toBe(false);
    expect(await leases.stopOf(TREE)).toBeUndefined();

    expect(() => stopRequestedOn(connection, TREE, { mode: "bogus" as never, now: 0 })).toThrow(
      ValidationError.DtoInvalid,
    );
    expect(() => stopRequestedOn(connection, TREE, { mode: "bogus" as never, now: 0 })).toThrow(
      /requestStop/,
    );
  });

  it("sqliteEndGuardOf checks lease ownership accurately and skips querying when lease is omitted", async () => {
    const { connection, leases } = setup();
    const guard = sqliteEndGuardOf(connection.database);
    const prepareSpy = vi.spyOn(connection.database, "prepare");
    expect(guard.isLeaseLost(TREE, undefined)).toBe(false);
    expect(prepareSpy).not.toHaveBeenCalled();
    prepareSpy.mockRestore();
    expect(guard.isLeaseLost(TREE, { token: 1, holderInstanceId: "inst" })).toBe(false);

    const lease = await held(leases);
    const own = { token: lease.token, holderInstanceId: lease.holderInstanceId };
    const stale = { token: lease.token + 1, holderInstanceId: lease.holderInstanceId };
    expect(guard.isLeaseLost(TREE, own)).toBe(false);
    expect(guard.isLeaseLost(TREE, stale)).toBe(true);
    expect(guard.isInterrupted(TREE, own)).toBe(false);
    expect(guard.isInterrupted(TREE, stale)).toBe(true);
  });
});

describe("sqlite-undo", () => {
  it("parses non-null undos with all fields and reads fence rows faithfully", async () => {
    const { connection, leases } = setup();
    const lease = await held(leases);
    const parsed = UndosColumn.parse(
      JSON.stringify([{ undoId: "u1", scope: UndoScope.Part, state: UndoState.Begun }]),
    );
    expect(parsed).toStrictEqual([{ undoId: "u1", scope: UndoScope.Part, state: UndoState.Begun }]);

    expect(
      await leases.beginUndo(TREE, leaseOf(lease), { undoId: "u1", scope: UndoScope.Part }),
    ).toBe(BeginUndoAnswer.Begun);
    expect(sqliteUndoFenceOf(connection.database, TREE)).toStrictEqual({
      undos: [{ undoId: "u1", scope: UndoScope.Part, state: UndoState.Begun }],
      isHeldStop: false,
      isStopped: false,
      isCancelled: false,
      isHeld: false,
      fencedThroughToken: null,
    });

    // repeated beginUndo writes nothing extra and returns Begun
    expect(
      await leases.beginUndo(TREE, leaseOf(lease), { undoId: "u1", scope: UndoScope.Part }),
    ).toBe(BeginUndoAnswer.Begun);

    // finishing a part undo on an unstopped tree clears undos back to SQL NULL
    expect(await leases.finishUndo(TREE, leaseOf(lease), "u1")).toBe(true);
    const row = connection.database
      .prepare("SELECT undos FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?")
      .get(TREE.tenantId, TREE.rootExecutionId) as { undos: string | null };
    expect(row.undos).toBeNull();

    // finishing an unknown undo leaves undos NULL and returns true
    expect(await leases.finishUndo(TREE, leaseOf(lease), "missing")).toBe(true);
  });

  it("refuses stopped, lost, tree-scoped child, and erased undo calls", async () => {
    const { connection, leases } = setup();
    const lease = await held(leases);
    const child = await held(leases, CHILD);

    // child cannot begin a whole-tree undo
    await expect(
      leases.beginUndo(TREE, leaseOf(child), { undoId: "u-bad", scope: UndoScope.Tree }),
    ).rejects.toThrow(TypeError);

    // lost/wrong lease answers LeaseLost / false
    const lost = { ...leaseOf(lease), token: lease.token + 5 };
    expect(await leases.beginUndo(TREE, lost, { undoId: "u-lost", scope: UndoScope.Part })).toBe(
      BeginUndoAnswer.LeaseLost,
    );
    expect(await leases.finishUndo(TREE, lost, "u-lost")).toBe(false);

    // stopped uncancelled tree refuses new undo without writing undos
    await leases.requestStop(TREE, InterruptMode.Immediate);
    expect(
      await leases.beginUndo(TREE, leaseOf(lease), { undoId: "u-stop", scope: UndoScope.Part }),
    ).toBe(BeginUndoAnswer.Stopped);

    // erased tree refuses beginUndo and finishUndo with their writer names
    erase(connection, TREE);
    await expect(
      leases.beginUndo(TREE, leaseOf(lease), { undoId: "u-erased", scope: UndoScope.Part }),
    ).rejects.toMatchObject({ effect: "beginUndo" });
    await expect(leases.finishUndo(TREE, leaseOf(lease), "u-erased")).rejects.toMatchObject({
      effect: "finishUndo",
    });
    await expect(
      leases.beginUndo(TREE, leaseOf(lease), { undoId: "u-erased", scope: UndoScope.Part }),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
  });

  it("refuses fenced root and child undos with undo details and allows reclaimed root tokens above the fence", async () => {
    const { connection, leases } = setup();
    const rootLease = await held(leases);
    const childLease = await held(leases, CHILD);
    connection.database
      .prepare(
        "INSERT INTO execution_ids (execution_id, tenant_id, root_execution_id) VALUES (?, ?, ?)",
      )
      .run(CHILD.rootExecutionId, TREE.tenantId, TREE.rootExecutionId);
    await leases.requestPause(TREE, { mode: InterruptMode.Immediate });

    // root at token === fenced (1 === 1) is refused
    await expect(
      leases.beginUndo(TREE, leaseOf(rootLease), { undoId: "u1", scope: UndoScope.Part }),
    ).rejects.toBeInstanceOf(ExecutionPauseFencedError);
    await expect(
      leases.beginUndo(TREE, leaseOf(rootLease), { undoId: "u1", scope: UndoScope.Part }),
    ).rejects.toMatchObject({
      tenantId: TREE.tenantId,
      rootExecutionId: TREE.rootExecutionId,
      scopeKey: `${TREE.tenantId}:${TREE.rootExecutionId}`,
      leaseExecutionId: TREE.rootExecutionId,
      token: 1,
      effect: "undo",
    });
    await expect(leases.finishUndo(TREE, leaseOf(rootLease), "u1")).rejects.toBeInstanceOf(
      ExecutionPauseFencedError,
    );

    // unpause, reclaim root to token 2 (> fenced 1): both root and child (token 1) may undo
    await leases.unpause(TREE);
    const reclaimed = await leases.reclaim(rootLease, hours(1));
    if (reclaimed === undefined) throw new Error("expected reclaimed lease");
    expect(
      await leases.beginUndo(TREE, leaseOf(reclaimed), { undoId: "u1", scope: UndoScope.Part }),
    ).toBe(BeginUndoAnswer.Begun);
    expect(
      await leases.beginUndo(TREE, leaseOf(childLease), { undoId: "u2", scope: UndoScope.Part }),
    ).toBe(BeginUndoAnswer.Begun);

    // deleting the root lease row makes rootTokenOf return 0 (<= fenced 1): child undo is refused
    connection.database
      .prepare("DELETE FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?")
      .run(TREE.tenantId, TREE.rootExecutionId);
    await expect(
      leases.beginUndo(TREE, leaseOf(childLease), { undoId: "u3", scope: UndoScope.Part }),
    ).rejects.toBeInstanceOf(ExecutionPauseFencedError);

    // with no fence (NULL) and no root lease row (rootTokenOf === 0), child undo is still allowed
    connection.database
      .prepare(
        "UPDATE agboss_tree_fences SET fenced_through_token = NULL WHERE tenant_id = ? AND root_execution_id = ?",
      )
      .run(TREE.tenantId, TREE.rootExecutionId);
    expect(
      await leases.beginUndo(TREE, leaseOf(childLease), { undoId: "u3", scope: UndoScope.Part }),
    ).toBe(BeginUndoAnswer.Begun);
  });
});
