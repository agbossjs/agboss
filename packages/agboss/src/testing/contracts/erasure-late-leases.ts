import { InterruptMode } from "../../app/interrupt-types.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import { StatusTrigger, ThreadStatus, type NewStatusTransition } from "../../turns/index.js";
import type { LateWriter, Writer } from "./erasure-late.js";

/**
 * The lease store's late writers of the erasure contract (#1604, #1471 decision 25): an operator's command frozen
 * before the lease store's write when the erasure of its tree runs — a pause with its free-text reason, a cancel, a
 * stop, the framework's hold — each with the thread's history row (an actor, a reason). When it thaws, nothing of it
 * may be in a raw row: the tree's terminal `erased_at` refuses it, or it keeps nothing of a person.
 */

const treeOf = ({ subject }: Writer) => ({
  tenantId: subject.tenantId,
  rootExecutionId: subject.rootExecutionId,
});

/** The history row the command writes in its mark's transaction: the late canaries as its actor and its reason. */
const historyOf = (
  w: Writer,
  toStatus: ThreadStatus,
  trigger: StatusTrigger,
): NewStatusTransition => ({
  tenantId: w.subject.tenantId,
  threadId: w.subject.threadId,
  toStatus,
  trigger,
  actor: w.ledger.of(w.subject, `leases.${trigger}.actor`),
  reason: w.ledger.of(w.subject, `leases.${trigger}.reason`),
});

export const LEASE_LATE_WRITERS: readonly LateWriter[] = [
  {
    name: "an operator's pause of the lease store, with its reason and history row",
    run: (w) =>
      w.stores.leases.requestPause(
        treeOf(w),
        { mode: InterruptMode.Immediate, reason: w.ledger.of(w.subject, "leases.pauseReason") },
        historyOf(w, ThreadStatus.Pausing, StatusTrigger.Pause),
      ),
  },
  {
    name: "an operator's cancel of the lease store, with its history row",
    run: (w) =>
      w.stores.leases.requestCancel(
        treeOf(w),
        historyOf(w, ThreadStatus.Cancelling, StatusTrigger.Cancel),
      ),
  },
  {
    name: "an operator's stop of the lease store, with its history row",
    run: (w) =>
      w.stores.leases.requestStop(
        treeOf(w),
        InterruptMode.Immediate,
        historyOf(w, ThreadStatus.Stopping, StatusTrigger.Stop),
      ),
  },
  {
    name: "the framework's hold of the lease store, with its history row",
    run: (w) =>
      w.stores.leases.raiseFrameworkHold(
        treeOf(w),
        { reason: HoldReason.RequiredInputMissing },
        historyOf(w, ThreadStatus.Held, StatusTrigger.Hold),
      ),
  },
];
