import { ExecutionCancelledError } from "../../core/errors.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import type { ExecutionLeases } from "../execution-leases.js";
import { InterruptMode } from "../interrupt-types.js";
import { ExecutionPausedError, ExecutionStoppedError } from "../lease-stopped.js";

/**
 * Whether a child's tree lets it start a step (#1859), read from the root's lease row, one read for all its marks: a cancel, a
 * stop, an operator's pause, the framework's hold. Asked by the child's holder under the child's lease — before its first step
 * and before each further one — and by whoever would take the child up. A store that does not answer lets nothing start.
 */

/** Why no step of the child starts. */
export interface TreeRefusal {
  /** What the child stops with. An `ExecutionPausedError` ends nothing: the child stays as it is, to be taken up again. */
  readonly error: ExecutionCancelledError;
  /** Whether it reaches the steps in flight too: a cancel, a hold, an `Immediate` stop or pause. */
  readonly isImmediate: boolean;
  /** The marks could not be read: nothing is known of the tree, so nothing starts and nothing ends. */
  readonly isUnread?: true;
}

type MarksRead = Pick<ExecutionLeases, "markedOf">;

const refusedBy = (error: ExecutionCancelledError, mode: InterruptMode): TreeRefusal => ({
  error,
  isImmediate: mode === InterruptMode.Immediate,
});

const PAUSED = "the child's tree was paused";

/** What the marks of the child's tree refuse its next step with; `undefined` when it may start. */
export async function treeRefusalOf(
  leases: MarksRead,
  { tenantId, rootExecutionId }: Pick<QueuedChildExecution, "tenantId" | "rootExecutionId">,
): Promise<TreeRefusal | undefined> {
  let marks: Awaited<ReturnType<MarksRead["markedOf"]>>;
  try {
    marks = await leases.markedOf({ tenantId, rootExecutionId });
  } catch (cause) {
    const message = "whether the child's tree is paused, stopped or cancelled could not be read";
    const error = new ExecutionPausedError({ message, cause });
    return { error, isImmediate: false, isUnread: true };
  }
  // `Cancel > Stop > Pause`, as for the tree's holder; the framework's hold freezes at once
  if (marks.isCancelRequested)
    return refusedBy(
      new ExecutionCancelledError({ message: "the child's tree was cancelled" }),
      InterruptMode.Immediate,
    );
  if (marks.stop !== undefined)
    return refusedBy(
      new ExecutionStoppedError({ message: "the child's tree was stopped" }),
      marks.stop.mode,
    );
  if (marks.hold !== undefined)
    return refusedBy(new ExecutionPausedError({ message: PAUSED }), InterruptMode.Immediate);
  if (marks.pause !== undefined)
    return refusedBy(new ExecutionPausedError({ message: PAUSED }), marks.pause.mode);
  return undefined;
}
