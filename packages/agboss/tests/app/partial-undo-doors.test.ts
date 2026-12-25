/**
 * #1341: a begun partial undo stays partial across every door (lift, sweep, take, side path,
 * takeover, unpause, restart, cancel after hold, queued child, join, forEachItem).
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { ExecutionStatus, InterruptMode, ThreadStatus } from "../../src/index.js";
import {
  TestConcurrency,
  testWith,
  type TestApp,
  type VirtualClock,
} from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  door,
  ForEachDoorStart,
  JoinDoorStart,
  PartialUndoDoorsMemoryApplication,
  PartialUndoDoorsSqliteApplication,
  QueuedDoorStart,
  resetDoor,
} from "./fixtures/partial-undo-doors.workflow.js";

sqliteFilePerTest();
beforeEach(resetDoor);

const THREAD = "t-doors";
const statusesOf = async (app: TestApp) =>
  (await app.getStatusHistory(THREAD)).map((change) => change.toStatus);
const heldIds = async (app: TestApp) =>
  (await app.listHeld()).items.map((held) => held.executionId);
const swept = async (clock: VirtualClock, sweeps: number): Promise<void> => {
  for (let sweep = 0; sweep < sweeps; sweep += 1) await clock.advance(SWEEP_EVERY);
};

function makeHoldGate(): { readonly wait: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

describe.each([
  ["in memory", PartialUndoDoorsMemoryApplication, undefined],
  ["SQLite", PartialUndoDoorsSqliteApplication, "listed" as const],
] as const)("partial undo doors (%s)", (_store, application, storage) => {
  const pair = testWith(application, {
    instances: 2,
    concurrency: TestConcurrency.Real,
    ...(storage === undefined ? {} : { storage }),
  });
  const single = testWith(application, {
    concurrency: TestConcurrency.Real,
    ...(storage === undefined ? {} : { storage }),
  });

  for (const [label, start, refundStart, booked] of [
    ["join", JoinDoorStart, "refund-start", "booked"],
    ["forEachItem", ForEachDoorStart, "item-refund-start", "item-booked"],
  ] as const) {
    pair(
      `${label}: lift, sweep, take, side path and takeover finish only the part; deposit stays`,
      async ({ apps, clock, leases }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("two instances");
        await Promise.all(apps.map((app) => app.ready()));
        const gate = makeHoldGate();
        let blocked = false;
        door.onRefund = async () => {
          if (blocked) return;
          blocked = true;
          await gate.wait;
        };
        const call = execute(first, start, { note: "n" }, { threadId: THREAD }).catch(
          (error: unknown) => error,
        );
        await until(() => door.ran.includes(refundStart), "the partial undo to begin");
        const executionId = "execution-1";
        const tree = { tenantId: "default", rootExecutionId: executionId };
        await first
          .resolve(ExecutionLeaseRepository)
          .raiseFrameworkHold(tree, { reason: HoldReason.EffectOutcomeUnknown });
        leases.freeze(first);
        await until(async () => (await heldIds(second)).length === 1, "the tree to be held");

        await second.liftHold({ executionId });
        await clock.advance(SWEEP_EVERY);
        await clock.advance(SWEEP_EVERY);
        await until(
          async () => (await statusesOf(second)).at(-1) === ThreadStatus.Finished,
          "the tree to finish",
        );

        gate.open();
        leases.thaw(first);
        await call;

        expect(door.ran).toContain("deposit");
        expect(door.ran).toContain(booked);
        expect(door.ran).not.toContain("deposit returned");
        expect(door.ran).toContain("next");
        expect(await heldIds(second)).toEqual([]);
      },
    );
  }

  single(
    "unpause finishes a begun part without undoing the parent deposit",
    async ({ app, clock }) => {
      const gate = makeHoldGate();
      let blocked = false;
      door.onRefund = async () => {
        if (blocked) return;
        blocked = true;
        await gate.wait;
      };
      const call = execute(app, JoinDoorStart, { note: "n" }, { threadId: THREAD }).catch(
        (error: unknown) => error,
      );
      await until(() => door.ran.includes("refund-start"), "the partial undo to begin");
      // Request Immediate pause directly on the fence row so finishUndo is fenced and app.unpause finishes the begun part.
      const tree = { tenantId: "default", rootExecutionId: "execution-1" };
      await app
        .resolve(ExecutionLeaseRepository)
        .requestPause(tree, { mode: InterruptMode.Immediate });
      gate.open();
      const paused = await call;
      expect(paused).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });

      const finished = await app.unpause(THREAD);
      await swept(clock, 2);

      expect(finished.status).toBe(ExecutionStatus.Finished);
      expect(door.ran).toContain("deposit");
      expect(door.ran).toContain("refunded");
      expect(door.ran).not.toContain("deposit returned");
    },
  );

  single(
    "cancel after the hold undoes the whole tree, including the parent deposit",
    async ({ app }) => {
      const gate = makeHoldGate();
      let blocked = false;
      door.onRefund = async () => {
        if (blocked) return;
        blocked = true;
        await gate.wait;
      };
      const call = execute(app, JoinDoorStart, { note: "n" }, { threadId: THREAD }).catch(
        (error: unknown) => error,
      );
      await until(() => door.ran.includes("refund-start"), "the partial undo to begin");
      const tree = { tenantId: "default", rootExecutionId: "execution-1" };
      await app
        .resolve(ExecutionLeaseRepository)
        .raiseFrameworkHold(tree, { reason: HoldReason.EffectOutcomeUnknown });
      gate.open();
      await call;

      await app.cancel(THREAD);

      expect(door.ran).toContain("deposit returned");
      expect(door.ran).toContain("refunded");
      expect((await statusesOf(app)).at(-1)).toBe(ThreadStatus.Cancelled);
    },
  );

  pair(
    "queued child: a begun part finishes on worker takeover before the child continues; deposit stays",
    async ({ apps, clock, leases }) => {
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances");
      await Promise.all(apps.map((app) => app.ready()));
      const gate = makeHoldGate();
      let blocked = false;
      door.onRefund = async () => {
        if (blocked) return;
        blocked = true;
        await gate.wait;
      };
      const call = execute(first, QueuedDoorStart, { note: "n" }, { threadId: THREAD });
      await until(() => door.ran.includes("refund-start"), "the queued child's partial undo");
      leases.freeze(first);
      await clock.advance(SWEEP_EVERY);
      await clock.advance(SWEEP_EVERY);
      await until(
        async () => (await statusesOf(second)).at(-1) === ThreadStatus.Finished,
        "the tree to finish after takeover",
      );
      gate.open();
      leases.thaw(first);
      await call.catch(() => undefined);

      expect(door.ran).toContain("deposit");
      expect(door.ran).toContain("refunded");
      expect(door.ran).not.toContain("deposit returned");
      expect(door.ran).toContain("next");
    },
  );
});

describe("partial undo door: restart on SQLite", () => {
  const test = testWith(PartialUndoDoorsSqliteApplication, {
    instances: 2,
    concurrency: TestConcurrency.Real,
    storage: "listed",
  });

  test("closing and reopening after a held partial undo finishes only the part", async ({
    apps,
    clock,
  }) => {
    const [first, second] = apps;
    if (first === undefined || second === undefined) throw new Error("two instances");
    const gate = makeHoldGate();
    let blocked = false;
    door.onRefund = async () => {
      if (blocked) return;
      blocked = true;
      await gate.wait;
    };
    const call = execute(first, JoinDoorStart, { note: "n" }, { threadId: THREAD }).catch(
      (error: unknown) => error,
    );
    await until(() => door.ran.includes("refund-start"), "the partial undo to begin");
    const tree = { tenantId: "default", rootExecutionId: "execution-1" };
    await first
      .resolve(ExecutionLeaseRepository)
      .raiseFrameworkHold(tree, { reason: HoldReason.EffectOutcomeUnknown });
    gate.open();
    await call;
    await first.close();

    await second.ready();
    await second.liftHold({ executionId: "execution-1" });
    await clock.advance(SWEEP_EVERY);
    await clock.advance(SWEEP_EVERY);
    await until(async () => {
      const history = await second.getStatusHistory(THREAD);
      return history.at(-1)?.toStatus === ThreadStatus.Finished;
    }, "the reopened app to finish the tree");
    expect(door.ran).toContain("deposit");
    expect(door.ran).toContain("refunded");
    expect(door.ran).not.toContain("deposit returned");
  });
});
