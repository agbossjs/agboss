import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
  TreeMarks,
} from "../infrastructure/execution-lease.repository.js";
import {
  BeginUndoAnswer,
  type UndoLease,
  type UndoRequest,
} from "../infrastructure/execution-undo.js";
import type { FrameLease } from "../flow/context/frame.js";
import type { LeaseTaking } from "./execution-leases.js";
import { ReportingLease } from "./lease-reporting.js";
import { leaseScope } from "./lease-scope.js";

/**
 * The undos of a held lease's tree on its fence row (`ExecutionLeaseRepository.beginUndo`): each call names the token held now, and
 * a lease the store calls over is lost here too.
 */
export abstract class UndoingLease extends ReportingLease {
  protected readonly repository: ExecutionLeaseRepository;

  protected constructor(
    taking: Pick<LeaseTaking, "repository" | "events">,
    tree: ExecutionTree,
    initial: Pick<ExecutionLease, "token" | "takenOverFrom">,
  ) {
    super(taking.events, tree, initial);
    this.repository = taking.repository;
  }

  /** The lease as it is held now; one given up already is lost. */
  protected abstract heldNow(): ExecutionLease | undefined;

  /** Ends the holder: the lease is another's. */
  protected abstract lost(): never;

  #requireHeld(): ExecutionLease {
    return this.heldNow() ?? this.lost();
  }

  async beginUndo(
    this: UndoingLease & FrameLease,
    tree: ExecutionTree,
    undo: UndoRequest,
  ): Promise<BeginUndoAnswer> {
    const lease = this.#undoLease();
    const answer = await leaseScope(this, () => this.repository.beginUndo(tree, lease, undo));
    return answer === BeginUndoAnswer.LeaseLost ? this.lost() : answer;
  }

  async finishUndo(
    this: UndoingLease & FrameLease,
    tree: ExecutionTree,
    undoId: string,
  ): Promise<void> {
    const lease = this.#undoLease();
    if (!(await leaseScope(this, () => this.repository.finishUndo(tree, lease, undoId))))
      this.lost();
  }

  undoMarksOf(this: UndoingLease & FrameLease, tree: ExecutionTree): Promise<TreeMarks> {
    return leaseScope(this, () => this.repository.markedOf(tree));
  }

  /** The lease as an undo names it on the tree's row. */
  #undoLease(): UndoLease {
    const { rootExecutionId, token, holderInstanceId } = this.#requireHeld();
    return { leaseExecutionId: rootExecutionId, token, holderInstanceId };
  }
}
