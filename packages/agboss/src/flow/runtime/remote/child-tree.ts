import type { ExecutionCancelledError } from "../../../core/errors.js";
import type { QueuedChildExecution } from "../../../infrastructure/child-execution-queue.repository.js";
import { remoteChildSignals } from "./remote-child-signals.js";
import { ExecutionRecordStatus } from "../../../infrastructure/execution-record.repository.js";

/** Why no step of a tree starts any more (#1859): its cancel, its stop, its pause; `isUnread` when the store did not answer. */
export interface ChildTreeRefusal {
  readonly error: ExecutionCancelledError;
  readonly isUnread?: true;
}

/** A child, by the tree it belongs to. */
export type ChildOfTree = Pick<QueuedChildExecution, "tenantId" | "rootExecutionId">;

/** What a parent asks of its child's tree, on the instance's stores (`app/remote/waiting-parent.ts`). */
export interface ChildTree {
  /** The refusal the store holds now. */
  refusalOf(child: ChildOfTree): Promise<ChildTreeRefusal | undefined>;
  /** The same for a waiting parent's look, up to a second old: one read a second for all children of a tree. */
  seenRefusalOf(child: ChildOfTree): Promise<ChildTreeRefusal | undefined>;
  /** Whether nobody runs the child now. */
  isAtRest(row: QueuedChildExecution): Promise<boolean>;
}

/**
 * A waiting parent's looks at a child that has not settled (#1859), made in the look it takes at the child's row anyway. A
 * child whose worker is gone is offered to the live workers only while its tree goes on. In a tree that is paused, stopped or
 * cancelled the parent waits for the child's step in flight, and once nobody runs the child it stops there itself: its tree
 * parks or ends, and an unpaused parent finds the row as it was left. While the marks cannot be read the child is neither
 * offered nor given up.
 */
export class ChildOffers {
  /** The next offer is the first since the parent waits, or since the tree went on. */
  #isAnew = true;

  constructor(private readonly tree: ChildTree | undefined) {}

  async look(row: QueuedChildExecution): Promise<void> {
    const { tree } = this;
    if (tree === undefined) {
      this.#offer(row);
      return;
    }
    const refusal = await tree.seenRefusalOf(row);
    if (refusal === undefined) {
      this.#offer(row);
      return;
    }
    if (refusal.isUnread === true) return;
    this.#isAnew = true;
    if (!(await tree.isAtRest(row))) return;
    // unpaused while the lease was asked for: the child goes on, and so does its parent
    const still = await tree.refusalOf(row);
    if (still !== undefined && still.isUnread !== true) throw still.error;
  }

  #offer(row: QueuedChildExecution): void {
    if (row.status !== ExecutionRecordStatus.Running) return;
    remoteChildSignals.running(row, this.#isAnew);
    this.#isAnew = false;
  }
}
