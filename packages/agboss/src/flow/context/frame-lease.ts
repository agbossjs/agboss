import type { ExecutionError } from "../../core/error-families/run-errors.js";
import type { StoreWithoutVerdict } from "../../infrastructure/store-call-timeout.js";
import type { InterruptFenced } from "../../app/lease-stopped.js";
import type { OutboundCallRecord } from "../../infrastructure/outbound-call-record.js";
import type { TreeMarks } from "../../infrastructure/execution-lease.repository.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import type { BeginUndoAnswer, UndoRequest } from "../../infrastructure/execution-undo.js";
import type { Milliseconds } from "../../units/index.js";
import type {
  IdempotencyRunReport,
  HandOverReport,
  OutboundCallReport,
  ToolAnswerWithheldReport,
} from "../../app/audit-log.js";

/**
 * The held lease as a step's `executionContext.fence` reads it (#471, internal): the live token and
 * confirmation of the one lease, the checks against it, its running steps.
 */
export interface FrameLease {
  readonly tenantId: string;
  readonly leaseExecutionId: string;
  readonly scopeKey: string;
  /** The lease's `token`; `undefined` while it is yielded (no lease held). */
  readonly token: number | undefined;
  /** The instance that holds it at `token` (#1689 review): what a fencing store compares beside the token; none: not named. */
  readonly holderInstanceId?: string | undefined;
  /** Until when (wall ms, for reading) the holder trusts it (#533); `POSITIVE_INFINITY` while yielded. */
  readonly trustedUntil: number;
  /** Yielded while remote children run (#333 PR 4): nothing held, nothing to fence with. */
  readonly isYielded: boolean;
  /** Throws the lease's `ExecutionLeaseLostError` when lost or past `trustedUntil` (expiring it first). */
  assertHeld(): void;
  /** Renews in the store now: confirmed → the after-renewal checks; anything else → lost, rejected. */
  renewNow(): Promise<void>;
  /**
   * A step of the tree runs (#471): the lease is not yielded under it — taken back first when it
   * was — and the function leaves. An undo (#484 s07) is entered so too, `{ isUndo: true }`: a
   * clean-up, which an `AfterStep` stop does not refuse.
   */
  enterStep(options?: { readonly isUndo?: boolean }): Promise<() => void>;
  /**
   * The `AfterStep` stop or pause found so far, which `enterStep` refuses a step with: read again by a step that waited after it entered
   * (#1616); none: absent or `undefined`.
   */
  readonly stoppedAfterStep?: Error | undefined;
  /**
   * A step under it was handed over (#501): its row of the audit log and `onStepHandedOver`,
   * recorded before the lease is released; absent where no audit log is kept (a unit runner).
   */
  recordHandOver?(report: HandOverReport): void;
  /** A step under it called a fenced effect (#501): its row and `onIdempotencyRun`, in order. */
  recordIdempotencyRun?(report: IdempotencyRunReport): void;
  /** A step under it moved a call that leaves the system (#505): its row and `onOutboundCall`. */
  recordOutboundCall?(report: OutboundCallReport): void;
  /** A tool a step under it ran had its answer withheld (#1763): its row and `onToolAnswerWithheld`. */
  recordToolAnswerWithheld?(report: ToolAnswerWithheldReport): void;
  /** The tree it moves ends as cancelled and leaves a call of unknown outcome (#1843): its row. */
  recordCallLeft?(call: OutboundCallRecord): void;
  /**
   * A fenced write or a call of a step under it was refused because its tree's cancel is durable
   * (#909, `ExecutionError.CancelFenced`): the holder stops the tree as cancelled — its signal
   * aborts, the open undos run under this very lease — at once, not at its next renewal.
   */
  cancelFound?(cause: ExecutionError.CancelFenced | InterruptFenced): void;
  /**
   * The lease is not released before `attempt` settles (#508): an outbound call's attempt in flight
   * keeps it open — renewed on — so no other instance takes its pending intent for gone.
   */
  keepWhile?(attempt: Promise<unknown>, maxWait: Milliseconds): void;
  /**
   * How long (ms) the holder still trusts the lease (#928): what a store call under it is bounded
   * by; absent where no holder trusts one (a unit runner).
   */
  readonly left?: number;
  /** Aborted when the lease is lost (#928): a call hanging under it ends then, not at its bound. */
  readonly signal?: AbortSignal;
  /**
   * Begins an undo on the tree's fence row, in one order with its stop (`ExecutionLeaseRepository.beginUndo`), and finishes
   * it; a lease the store calls over is a hand-over. Absent where no lease store is asked (a unit runner).
   */
  beginUndo?(tree: ExecutionTree, undo: UndoRequest): Promise<BeginUndoAnswer>;
  finishUndo?(tree: ExecutionTree, undoId: string): Promise<void>;
  /** The marks of the tree's row, read from the store: its stop, its cancel, its undos. */
  undoMarksOf?(tree: ExecutionTree): Promise<TreeMarks>;
  /**
   * A store call under the lease gave no verdict (#928, #1609): the holder stops as if
   * its lease expired — no release, the lease expires in the store — and the next holder reconciles.
   */
  abandon?(cause: StoreWithoutVerdict): Promise<void>;
}
