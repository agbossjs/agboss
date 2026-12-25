import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { EndedTreeUndo } from "./tree-unwind.js";
import type { ExecutionTreeRepository } from "../infrastructure/execution-tree.repository.js";
import type { Clock } from "../infrastructure/clock.js";
import type { InterruptedRun } from "../run/continue-agent.js";
import type { TreeResume } from "../run/resume-map.js";
import type { AgentExecutionOutput, AgentExecutionDeps } from "../run/types.js";
import type { AppDeps } from "./app-deps.js";
import type { AuditLogReader } from "./app-deps-parts.js";
import type { CancelWatch } from "./cancel-watch.js";
import type { ExecutionLeases, HeldExecutionLease } from "./execution-leases.js";
import type { LiveRuns, TreeCall } from "./live-runs.js";
import type { PausedRunBook } from "./paused-runs.js";
import type { RecordedAnswer } from "./resume.js";
import type { AdmittingLease, RootAdmission, RootAdmissionOf } from "./root-admission.js";
import type { TreePins } from "./root-routing.js";
import type { ObservedExecution } from "./run-events.js";
import type { ExecutionOutput } from "./types.js";

/** The types of moving an execution tree (`tree-moves.ts`): types only, nothing loaded. */

import type { AnswerFit } from "./answer-fit.js";

export type { TreeCall } from "./live-runs.js";

/** One pass of the tree: the run deps it moves with (its leased checkpointer) and its signal. */
export type TreePass = (
  deps: AgentExecutionDeps<string>,
  signal: AbortSignal,
) => Promise<AgentExecutionOutput>;

/** What moving a tree needs from its workflow's app. */
export interface TreeMoveParts {
  readonly deps: AppDeps;
  readonly live: LiveRuns;
  readonly paused: PausedRunBook;
  readonly leases: ExecutionLeases;
  readonly trees: ExecutionTreeRepository;
  /** The application's clock: when a tree's pauses were cancelled. */
  readonly clock: Clock;
  /** The business time (#884, #886): when a pause is due and when it expired; absent: `clock`. */
  readonly business?: Clock;
  /** The audit log, read by a pass that takes a tree over for the passes lost before it (#853). */
  readonly auditLog?: AuditLogReader | undefined;
  /** Whether this build can use the answers a pass is about to take (#1614); absent (a test's minimal parts): it can. */
  readonly answerFit?: AnswerFit | undefined;
  /**
   * The move is one of a sweep's look, which visits its trees one after another (#1850): an end that would wait for a child
   * on another instance is handed over, and the recovery of `running` trees, each beside the others, goes on with it.
   */
  readonly isLook?: boolean | undefined;
  /** Hears the output of every pass, its record included, before its end is observed (#886). */
  readonly onPassEnded?: ((output: ExecutionOutput) => void) | undefined;
  /** The build's check of a resume whose answer was recorded without it (#1925); absent: a test's minimal parts. */
  readonly admitAnswered?:
    | ((
        state: TreeState,
        lease?: AdmittingLease,
        pauses?: readonly Pick<PauseRecord, "workflow" | "nodeId">[],
      ) => Promise<void>)
    | undefined;
  /** What the trees of the instance are pinned to (#1665); absent: to nothing. */
  readonly pins?: TreePins | undefined;
  /** Whether this build may continue a root that a resume or an unpause is about to move (#1614). */
  readonly admissionOf?: RootAdmissionOf | undefined;
}

/** What a mover needs beside: whether this build may continue a root that a resume or an unpause is about to move. */
export interface TreeMoverParts extends TreeMoveParts {
  readonly admissionOf: RootAdmissionOf;
}

/** A pass and the answers it takes (none for a tree's first pass or a recovery from its checkpoint). */
export interface PlannedPass {
  readonly pass: TreePass;
  readonly resume?: TreeResume | undefined;
  /** True only for a brand-new `first` pass whose Turn record may not exist yet. */
  readonly isFirst?: boolean | undefined;
  /** Writes the unstarted first pass's Turn record and initial checkpoint before parking. */
  readonly parkFirst?: ((lease: HeldExecutionLease) => Promise<void>) | undefined;
}

/** What a pass is moved under: the tree's lease and the watch over its cancel request (#360). */
export interface HeldPass {
  readonly lease: HeldExecutionLease;
  readonly watch: CancelWatch;
  /** What the undo of a pass that fails ran: its error event's and its kept record's (#635). */
  readonly undo: EndedTreeUndo;
}

/** A pass that takes recorded answers. */
export interface AnsweredPass extends PlannedPass {
  readonly resume: TreeResume;
}

/** The tree of an execution: its id, thread, tenant and the version it started on (its events). */
export type TreeState = ObservedExecution;

/**
 * Whether this build may continue the tree, asked and written on it under the lease just taken (#1614): what was decided before
 * the lease was about a tree its last holder, maybe of another build, still moved. It rejects to refuse: the lease goes back.
 */
export type AdmitUnderLease = RootAdmission["under"];

/** What a recovery needs of a root and reads only once its lease is held (#1614): its trusted origin, and its thread's owner. */
export interface AdmittedRoot {
  readonly origin?: ObservedExecution["origin"] | undefined;
  readonly contexts?: ObservedExecution["contexts"] | undefined;
  readonly ownerId?: string | undefined;
}

/** `AdmitUnderLease` of a recovery, with what it read under the lease: the first read of the tree since the take. */
export type AdmitRecovery = (lease: AdmittingLease) => Promise<AdmittedRoot>;

/** What an expiry's move calls once the tree is its own to move: the build's admission, then the look's callback. */
export interface ExpiryTaking {
  readonly admit?: AdmitUnderLease | undefined;
  readonly onTaken?: (() => void) | undefined;
}

export interface TreeMoves {
  /**
   * A new tree's first pass (`app.execute`) under its lease, then the drain. A root worker (#1614) passes the lease it
   * already took, and the pass moves under that one.
   */
  first(
    state: TreeState,
    call: TreeCall,
    pass: TreePass,
    held?: HeldExecutionLease,
    parkFirst?: (deps: AgentExecutionDeps<string>) => Promise<void>,
  ): Promise<ExecutionOutput>;
  /**
   * A resume's second phase: the tree's lease (waiting while another call holds it), then every
   * decision recorded for its waiting pauses; the tree's current output when a holder took them.
   */
  resumed(answer: RecordedAnswer, call: TreeCall): Promise<ExecutionOutput>;
  /**
   * Recovery (#265 S30): an interrupted tree's lease when it is free, then its pass from its last
   * checkpoint (its resolved pause first); `undefined` when another holds it or it ended meanwhile.
   * `held`: the lease its caller took already, for this move.
   */
  recovered(
    interrupted: InterruptedRun,
    call: TreeCall,
    admit?: AdmitRecovery,
    held?: HeldExecutionLease,
  ): Promise<ExecutionOutput | undefined>;
  /**
   * A root with a cancel request (#360) or an automatic undo under way (#340 PR 4) is ended without
   * a pass when its lease is free, whatever config it started on; `true` when it had either (its
   * holder, if any, ends it).
   */
  endIfEnding(interrupted: InterruptedRun): Promise<boolean>;
  /**
   * The expiry look's move (#941): the tree of `interrupted` rests paused with a pause whose deadline
   * passed — under its lease (not free: skipped), the root marked `running`, the due pauses expired,
   * the pass that takes them. Nothing to do when no pause is due or the tree is not resting.
   */
  expired(interrupted: InterruptedRun, call: TreeCall, taking?: ExpiryTaking): Promise<void>;
  /**
   * `app.unpause` (#1341c): the tree's lease (waiting for a holder that is still parking), then the
   * freeze lifted — a tree parked at a step boundary continues from its checkpoint
   * (`ResumeReason.Unpaused`), one that rests at a business pause keeps waiting for it and takes what
   * was decided or due meanwhile.
   */
  unpaused(
    state: TreeState,
    call: TreeCall,
    command: { readonly ownerId?: string | undefined; readonly reason?: string | undefined },
  ): Promise<ExecutionOutput>;
}
