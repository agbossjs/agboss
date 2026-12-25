import { expect } from "vitest";
import { ExecutionStopFencedError } from "../../app/lease-stopped.js";
import { InterruptMode } from "../../app/interrupt-types.js";
import { UndoMark, undoerOf } from "../../infrastructure/effect-undo.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type { ExecutionLease } from "../../infrastructure/execution-lease.repository.js";
import { UndoScope } from "../../infrastructure/execution-undo.js";
import {
  OutboundCallStatus,
  type OutboundCallState,
} from "../../infrastructure/outbound-call.repository.js";
import type { EffectKey } from "../../infrastructure/fenced-effect.repository.js";
import type { ContractGroup } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import { businessKeyOf, keyOf, leaseOf, rejectionOf, treeOf } from "./fenced-effect-data.js";
import {
  intentOf,
  recorded,
  type OutboundCallCase,
  type OutboundCallTarget,
} from "./outbound-call-data.js";

/**
 * Outbound calls under an `Immediate` stop and a begun undo (`beginUndo`): a compensating call naming a begun `undoId` records
 * and claims attempts; every other new call or retry is refused (`ExecutionStopFencedError`). Settling an attempt that left
 * before the stop (`markCompleted`, `markFailed`) and `markUndoBegun` are never refused by the stop.
 */

const BEGUN = "a".repeat(64);
const FINISHED = "b".repeat(64);
const NEVER = "c".repeat(64);
const FAILURE = { name: "PaymentDeclinedError", code: "PaymentDeclinedError", message: "declined" };
const FAILED: OutboundCallState = {
  status: OutboundCallStatus.Failed,
  attempt: 1,
  attemptOwner: "owner-1",
};

const callerOf = (lease: ExecutionLease) => ({
  leaseExecutionId: lease.rootExecutionId,
  token: lease.token,
  holderInstanceId: lease.holderInstanceId,
});

const undoKey = (lease: ExecutionLease, name: string, undoId?: string): EffectKey =>
  effectKeyForTesting(keyOf(lease, name, `${lease.rootExecutionId}:${name}`), {
    isCompensation: true,
    ...(undoId === undefined ? {} : { undoId }),
  });

const begunPasses: OutboundCallCase = {
  name: "after an Immediate stop a compensating call of a begun undo passes; unnamed, unknown, finished and forward keys are refused",
  isFencing: true,
  run: async ({ first, second }) => {
    const lease = await leaseOf(first);
    await first.leases.beginUndo(treeOf(lease), callerOf(lease), {
      undoId: BEGUN,
      scope: UndoScope.Part,
    });
    await first.leases.beginUndo(treeOf(lease), callerOf(lease), {
      undoId: FINISHED,
      scope: UndoScope.Part,
    });
    await second.leases.requestStop(treeOf(lease), InterruptMode.Immediate);
    await first.leases.finishUndo(treeOf(lease), callerOf(lease), FINISHED);

    const refusedKeys = [
      undoKey(lease, "unnamed"),
      undoKey(lease, "never", NEVER),
      undoKey(lease, "finished", FINISHED),
      effectKeyForTesting(keyOf(lease, "forward"), { undoId: BEGUN }),
    ];
    for (const key of refusedKeys)
      expect(await rejectionOf(first.calls.saveIfAbsent(key, intentOf(key)))).toBeInstanceOf(
        ExecutionStopFencedError,
      );

    const refund = undoKey(lease, "refund", BEGUN);
    expect(await first.calls.saveIfAbsent(refund, intentOf(refund))).toBe(true);
    await first.calls.markFailed(refund, "owner-1", FAILURE, null);
    expect(await first.calls.markPending(refund, FAILED, { attempt: 2, attemptOwner: "o2" })).toBe(
      true,
    );
  },
};

const heldStopRefusesCalls: OutboundCallCase = {
  name: "after a stop of a held tree, even a begun undo's call is refused; an in-flight answer and markUndoBegun still pass",
  isFencing: true,
  run: async ({ first, second }) => {
    const held = await leaseOf(first);
    const sent = businessKeyOf(held);
    await recorded(first, sent);
    await first.leases.beginUndo(treeOf(held), callerOf(held), {
      undoId: BEGUN,
      scope: UndoScope.Part,
    });
    await first.leases.raiseFrameworkHold(treeOf(held), {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    await second.leases.requestStop(treeOf(held), InterruptMode.AfterStep);
    await second.leases.requestCancel(treeOf(held));
    await first.leases.release(held);
    const next = await leaseOf(first);

    const refund = undoKey(next, "refund", BEGUN);
    const settled = businessKeyOf(next);
    expect(await rejectionOf(first.calls.saveIfAbsent(refund, intentOf(refund)))).toBeInstanceOf(
      ExecutionStopFencedError,
    );
    expect(await first.calls.markCompleted(settled, "owner-1", '{"receipt":"r1"}', null)).toBe(
      true,
    );
    expect(
      await second.calls.markUndoBegun(settled, {
        maker: "owner-1",
        by: undoerOf("execution-1:charge-action:1"),
      }),
    ).toEqual({ mark: UndoMark.Marked });
  },
};

/** Outbound calls under an `Immediate` stop and a begun undo. */
export const outboundUndoStopCases = (): ContractGroup<OutboundCallTarget> => ({
  title: "an undo that began before a stop",
  cases: [begunPasses, heldStopRefusesCalls],
});
