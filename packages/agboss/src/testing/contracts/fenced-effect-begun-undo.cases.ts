import { expect } from "vitest";
import { ExecutionStopFencedError } from "../../app/lease-stopped.js";
import { InterruptMode } from "../../app/interrupt-types.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type { ExecutionLease } from "../../infrastructure/execution-lease.repository.js";
import { UndoScope } from "../../infrastructure/execution-undo.js";
import {
  IdempotencyRunStatus,
  type EffectKey,
} from "../../infrastructure/fenced-effect.repository.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import {
  keyOf,
  leaseOf,
  rejectionOf,
  treeOf,
  writing,
  type FencedEffectTarget,
  type WriteCount,
} from "./fenced-effect-data.js";

/**
 * An undo that began before an `Immediate` stop is ended, never left half done (`beginUndo`): its writes pass while the tree's
 * row records it as begun. Every other write of the tree is refused as before, and after a stop of a held tree an undo's too.
 */

type Case = ContractCase<FencedEffectTarget>;
type FencedEffectTargets = Parameters<Case["run"]>[0];

const BEGUN = "a".repeat(64);
const FINISHED = "b".repeat(64);
const NEVER = "c".repeat(64);

/** The key of an undo's write that names `undoId`, or none. */
const undoKey = (lease: ExecutionLease, name: string, undoId?: string): EffectKey =>
  effectKeyForTesting(keyOf(lease, name, `${lease.rootExecutionId}:${name}`), {
    isCompensation: true,
    ...(undoId === undefined ? {} : { undoId }),
  });

const begin = (
  first: FencedEffectTargets["first"],
  lease: ExecutionLease,
  undoId: string,
): Promise<unknown> =>
  first.leases.beginUndo(treeOf(lease), callerOf(lease), { undoId, scope: UndoScope.Part });

const callerOf = (lease: ExecutionLease) => ({
  leaseExecutionId: lease.rootExecutionId,
  token: lease.token,
  holderInstanceId: lease.holderInstanceId,
});

const begunPasses = (): Case => ({
  name: "after an Immediate stop a write of an undo that began before it passes; without an undoId, with one that never began or is finished, and a forward write naming the begun one are refused, nothing written",
  isFencing: true,
  run: async ({ first, second }) => {
    const lease = await leaseOf(first);
    await begin(first, lease, BEGUN);
    await begin(first, lease, FINISHED);
    await second.leases.requestStop(treeOf(lease), InterruptMode.Immediate);
    await first.leases.finishUndo(treeOf(lease), callerOf(lease), FINISHED);
    const count: WriteCount = { runs: 0 };
    const forward = effectKeyForTesting(keyOf(lease, "forward"), { undoId: BEGUN });

    for (const key of [
      undoKey(lease, "unnamed"),
      undoKey(lease, "never", NEVER),
      undoKey(lease, "finished", FINISHED),
      forward,
    ])
      expect(
        await rejectionOf(first.effects.runOnce(key, writing(first.rows, "refused", count))),
      ).toBeInstanceOf(ExecutionStopFencedError);
    const ran = await first.effects.runOnce(
      undoKey(lease, "refund", BEGUN),
      writing(first.rows, "refund", count),
    );

    expect(ran.status).toBe(IdempotencyRunStatus.Ran);
    expect(await second.rows.committed()).toEqual(["refund"]);
  },
});

const otherTreesUndo = (): Case => ({
  name: "an undo begun in another tree lets no write of this one pass after its Immediate stop",
  isFencing: true,
  run: async ({ first, second }) => {
    const mine = await leaseOf(first, "execution-1");
    await begin(first, await leaseOf(first, "execution-2"), BEGUN);
    await second.leases.requestStop(treeOf(mine), InterruptMode.Immediate);
    const count: WriteCount = { runs: 0 };

    const refused = await rejectionOf(
      first.effects.runOnce(undoKey(mine, "refund", BEGUN), writing(first.rows, "r", count)),
    );

    expect(refused).toBeInstanceOf(ExecutionStopFencedError);
    expect(count.runs).toBe(0);
  },
});

const heldStopRefuses = (): Case => ({
  name: "after a stop of a held tree, in either mode and with a cancel beside it, a begun undo's write is refused too",
  isFencing: true,
  run: async ({ first, second }) => {
    const held = await leaseOf(first);
    await begin(first, held, BEGUN);
    await first.leases.raiseFrameworkHold(treeOf(held), {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    await second.leases.requestStop(treeOf(held), InterruptMode.AfterStep);
    await second.leases.requestCancel(treeOf(held));
    // above the fence of the hold: only the stop can refuse it
    await first.leases.release(held);
    const lease = await leaseOf(first);
    const count: WriteCount = { runs: 0 };

    const refused = await rejectionOf(
      first.effects.runOnce(undoKey(lease, "refund", BEGUN), writing(first.rows, "r", count)),
    );

    expect(refused).toBeInstanceOf(ExecutionStopFencedError);
    expect(count.runs).toBe(0);
  },
});

/** What a stop leaves of an undo's writes. */
export const undoStopCases = (): ContractGroup<FencedEffectTarget> => ({
  title: "an undo that began before a stop",
  cases: [begunPasses(), otherTreesUndo(), heldStopRefuses()],
});
