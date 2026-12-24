import { expect } from "vitest";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { TreeGone } from "../../infrastructure/tree-gone.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import { InterruptMode } from "../../app/interrupt-types.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { StatusTrigger, ThreadStatus, type NewStatusTransition } from "../../turns/index.js";
import { seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";

type Instances = ContractInstances<ExecutionLeaseRepository>;

/** The erased tree of the cases, and one erased before anything was written of it. */
const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;
const BARE = { tenantId: "default", rootExecutionId: "root-2" } as const;

/** An operator's free text: a person's data, which no write may put back on an erased tree. */
const REASON = "Alice Example asked for it: call her on +1 555 0100";

/** The thread's history row a mark writes with its own transaction: the operator and their reason. */
const historyOf = (toStatus: ThreadStatus, trigger: StatusTrigger): NewStatusTransition => ({
  tenantId: TREE.tenantId,
  threadId: "thread-1",
  toStatus,
  trigger,
  actor: "alice@example.com",
  reason: REASON,
});

/** `write` is refused with `ExecutionError.Erased`, and the refusal names no value it carried. */
async function refused(write: Promise<unknown>): Promise<void> {
  const error: unknown = await write.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ExecutionError.Erased);
  expect(String(error)).not.toContain(REASON);
  expect(JSON.stringify(error)).not.toContain(REASON);
}

/**
 * The marks of an erased tree (#1604, #1471 decision 25): once `markErased` resolved, no write of the tree's
 * fence row that can carry a person's data lands — an operator's pause (its free-text reason), a cancel, a stop,
 * an unpause, the framework's hold raised or cleared (each with the thread's history row: an actor and a reason).
 * Each is refused with `ExecutionError.Erased`, nothing written: the row's marks stay as `markErased` left them,
 * whatever the tree carried before, `latchHoldLift` and `clearSteer` too. `markErased` itself — the one write of an erased
 * row — takes the framework's hold with the pause's reason: an erased tree is held by nobody. `recordSteer`'s refusal is
 * the pending directive's own (#1529).
 */
export const LEASE_ERASED_MARK_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1604: an erased tree refuses an operator's pause for good (ExecutionError.Erased) — no reason, no mode, no fence and no history row is written, whether it was paused before its erasure or never written at all",
    run: async ({ first, second }: Instances): Promise<void> => {
      const held = await first.acquire(TREE.tenantId, TREE.rootExecutionId, seconds(30));
      expect(held).toBeDefined();
      await first.requestPause(TREE, { mode: InterruptMode.AfterStep, reason: "before" });
      await second.markErased(TREE);
      await second.markErased(BARE);
      const erased = await first.pauseOf(TREE);
      expect(erased).toEqual({ pause: { mode: InterruptMode.AfterStep } });

      const pausing = historyOf(ThreadStatus.Pausing, StatusTrigger.Pause);
      const immediate = { mode: InterruptMode.Immediate, reason: REASON };
      await refused(second.requestPause(TREE, immediate, pausing));
      await refused(first.requestPause(TREE, { mode: InterruptMode.AfterStep, reason: REASON }));
      await refused(first.requestPause(BARE, immediate, pausing));
      await refused(second.requestPause(BARE, { mode: InterruptMode.AfterStep }));

      expect(await first.pauseOf(TREE)).toEqual(erased);
      expect(await second.pauseOf(TREE)).toEqual(erased);
      expect(await second.pauseOf(BARE)).toEqual({});
      expect(await first.markedOf(BARE)).toEqual({ isCancelRequested: false });
    },
  },
  {
    name: "#1604: an erased tree refuses every other mark that writes the thread's history — a cancel (with or without its row), a stop, an unpause, the framework's hold raised, latched and cleared, a directive cleared — with ExecutionError.Erased, its marks as they were",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.requestPause(TREE, { mode: InterruptMode.AfterStep, reason: "before" });
      await first.raiseFrameworkHold(TREE, { reason: HoldReason.RequiredInputMissing });
      await second.markErased(TREE);
      await second.markErased(BARE);
      const marks = await first.markedOf(TREE);
      const bare = await first.markedOf(BARE);

      const hold = { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "build-1" };
      for (const tree of [TREE, BARE]) {
        const cancelling = historyOf(ThreadStatus.Cancelling, StatusTrigger.Cancel);
        await refused(second.requestCancel(tree, cancelling));
        await refused(first.requestCancel(tree));
        const stopping = historyOf(ThreadStatus.Stopping, StatusTrigger.Stop);
        await refused(second.requestStop(tree, InterruptMode.Immediate, stopping));
        await refused(first.requestStop(tree, InterruptMode.AfterStep));
        await refused(second.unpause(tree, historyOf(ThreadStatus.Running, StatusTrigger.Unpause)));
        const holding = historyOf(ThreadStatus.Held, StatusTrigger.Hold);
        await refused(first.raiseFrameworkHold(tree, hold, holding));
        const lifting = historyOf(ThreadStatus.Running, StatusTrigger.LiftHold);
        await refused(second.clearFrameworkHold(tree, lifting));
        await refused(first.latchHoldLift(tree));
        await refused(second.clearSteer(tree, "s-1"));
      }

      expect(await first.markedOf(TREE)).toEqual(marks);
      expect(await second.markedOf(TREE)).toEqual(marks);
      expect(marks).toMatchObject({
        isCancelRequested: false,
        pause: { mode: InterruptMode.AfterStep },
      });
      expect(marks.hold).toBeUndefined();
      expect(await second.markedOf(BARE)).toEqual(bare);
      expect(bare).toEqual({ isCancelRequested: false });
    },
  },
  {
    name: "#1604: markErased clears the framework's hold in its own write — listFrameworkHolds and pauseOf no longer show the tree, the fence stays where the hold raised it; another tree's hold is kept",
    run: async ({ first, second }: Instances): Promise<void> => {
      const held = await first.acquire(TREE.tenantId, TREE.rootExecutionId, seconds(30));
      if (held === undefined) throw new Error("the first take of a free tree must take its lease");
      await first.raiseFrameworkHold(TREE, {
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: "b-1",
      });
      await first.latchHoldLift(TREE);
      await first.raiseFrameworkHold(BARE, { reason: HoldReason.CheckpointUnreadable });
      const all = { limit: 10 };
      expect((await second.listFrameworkHolds(all)).items).toHaveLength(2);

      expect(await second.markErased(TREE)).toBe(true);

      expect(await first.pauseOf(TREE)).toEqual({ fencedThroughToken: held.token });
      const left = await first.listFrameworkHolds(all);
      expect(left.items.map((one) => one.rootExecutionId)).toEqual([BARE.rootExecutionId]);
      expect(
        (await second.listFrameworkHolds({ ...all, reason: HoldReason.NoCompatibleBuild })).items,
      ).toEqual([]);
      expect((await second.listFrameworkHolds({ ...all, heldByBuildId: "b-1" })).items).toEqual([]);
      expect(await second.markErased(TREE)).toBe(false);
      expect(await first.pauseOf(TREE)).toEqual({ fencedThroughToken: held.token });
    },
  },
  {
    name: "#1689 treeGoneOf: an erased tree is said to be erased, by its root and by a child's id; a live tree and an id never claimed are not",
    run: async ({ first, second }: Instances): Promise<void> => {
      const { tenantId, rootExecutionId } = TREE;
      const child = `${rootExecutionId}/child`;
      await first.claimExecutionId({ tenantId, executionId: rootExecutionId });
      await first.claimExecutionId({ tenantId, executionId: child, rootExecutionId });
      expect(await second.treeGoneOf({ tenantId, executionId: child })).toBeUndefined();

      await first.markErased(TREE);

      for (const executionId of [rootExecutionId, child])
        expect(await second.treeGoneOf({ tenantId, executionId })).toBe(TreeGone.Erased);
      expect(await second.treeGoneOf({ tenantId, executionId: "never" })).toBeUndefined();
    },
  },
];
