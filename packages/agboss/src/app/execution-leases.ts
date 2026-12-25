import {
  headOf,
  type LeaseTaken,
  traceparentOfHead,
  type HeadCheckpoint,
  type HeadCheckpointReader,
  type RootCheckpoints,
  type RootThreadConfig,
} from "./head-checkpoint.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { AuditLogWriter } from "./audit-log-writer.js";
import { leaseMarksOf } from "./lease-marks.js";
import type { TreeMarkOps } from "./hold-marks.js";
import type { StoredToken } from "./lease-lost.js";
import type { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import { treeKeyOf } from "../infrastructure/in-memory-database.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { CancelRequestArgs } from "../infrastructure/execution-lease-contract.js";
import type { Clock } from "../infrastructure/clock.js";
import { seconds, type Milliseconds } from "../units/index.js";
import type { FrameLease } from "../flow/context/frame.js";
import { HeldLease } from "./held-lease.js";
import type { HeldLeases, LeftToExpire, TakenAfterLoss } from "./lease-fence.js";
import type { KeepGivenUp } from "./lease-abandon.js";
import { acquiredUnlessErased, freeNow, givenBack } from "./lease-erased.js";
import { EXECUTION_LEASE, sentAtOf } from "./lease-fence.js";
import type { NoteReading, ReadingNote } from "./takeover-reading.js";
import type { MarkedRows } from "./waiting-mark.js";
import { leaseReleases } from "./lease-releases.js";
import type { StoppableAfterStep } from "./lease-yields.js";
import { lossNoted } from "./loss-noted.js";
import { reportTake, unreadTakeOf } from "./take-report.js";

export type { HeldLeases } from "./lease-fence.js";

/** The audit events a held lease records (#501), in `lease-yields.ts` beside its other parts. */
export { AuditLogReports } from "./lease-yields.js";
export { auditLogWriterOf, type AuditLogParts, type AuditLogWriter } from "./audit-log-writer.js";

/**
 * Who moves an execution tree (#265, Q58): `app.execute` / `app.resume` hold the tree's lease
 * while they move it, renew it in the background every third of its length and right before
 * every checkpoint write, and release it when the pass ends (paused, finished or failed). While a
 * parent node awaits remote children in-step (#333 PR 4, S9 Q1), it yields the lease in
 * `ExecutionLeaseRepository` — still its own there, renewed on (#516) — and reclaims it before
 * continuing.
 */

/** How often a call waiting for a tree held elsewhere tries again (a release here wakes it at once). */
const RETRY_EVERY: Milliseconds = seconds(1);

/** A tree's lease while this instance moves the tree. */
export interface HeldExecutionLease
  extends FrameLease, StoredToken, LeftToExpire, StoppableAfterStep {
  readonly rootExecutionId: string;
  readonly stoppedAfterStep: Error | undefined;
  /** The take, and the one it took over from; absent for a lease that no take gave. */
  readonly taken?: LeaseTaken | undefined;
  /** What the take wrote down before the tree was read (#1878, `LeaseTake.isReading`); absent when its last holder gave it back. */
  readonly reading?: ReadingNote | undefined;
  /**
   * Aborted with `ExecutionLeaseLostError` when another instance took the lease, or when it ran
   * out with no renewal the store confirmed.
   */
  readonly signal: AbortSignal;
  /**
   * Renews now (before a checkpoint write); throws `ExecutionLeaseLostError` when lost. A store
   * error while the lease is still valid here resolves (the next renewal tries again).
   */
  renew(): Promise<void>;
  /**
   * Runs `check` after every renewal the store confirmed — the background one, the one before a
   * checkpoint write and `renewNow()` (#360: the holder looks for a cancel request); `check` never
   * throws.
   */
  afterEachRenewal(check: RenewalCheck): void;
  /**
   * Runs `listener` when a fenced write or a call of a step under this lease was refused by its
   * tree's cancel (#909, `cancelFound`): the holder's pass stops as cancelled at once.
   */
  whenCancelFound(listener: (cause: Error) => void): void;
  /**
   * Asks `check` before every step that starts under this lease (#1859): one it rejects does not start, and fails with that
   * error. Never asked for an undo. A remote child's holder reads its tree's marks there.
   */
  beforeEachStep(check: () => Promise<void>): void;
  /**
   * Yields the lease in `ExecutionLeaseRepository` while `wait` awaits remote children (#333 PR 4,
   * S9 Q1) — only while no other step of the tree runs (#471) — and reclaims it, at the next token,
   * before returning so `.join()` and checkpoint writes run under it. Yielded is not released
   * (#516): every instance sees the tree held, the renewals go on, a dead holder's lease expires.
   */
  yieldWhile<T>(wait: () => Promise<T>): Promise<T>;
  /**
   * Stops renewing and gives the lease up (nothing to give when it was lost) — for good with
   * `isRetired` (#520: `ExecutionLeaseRepository.retire`, the work under it is over).
   */
  release(options?: { readonly isRetired?: boolean }): Promise<void>;
  /**
   * N1 (#1852): releases the current fenced token and immediately acquires a new one on this same
   * `HeldExecutionLease` instance so renewals, saver calls, record writes, and final release all
   * stay under one lease. Returns `false` (and aborts `signal` with `ExecutionLeaseLostError`) if
   * another instance took the lease in between.
   */
  retakeAboveFence?(): Promise<boolean>;
}

/** What the holder does after a confirmed renewal of its lease (#360). */
export type RenewalCheck = () => Promise<void>;

/** The leases of one application instance's trees. */
/**
 * The tree's lease and its marks, as the app moves a tree (`requestStop` and `stopOf` are the lease
 * store's own, #1341b: the stop is durable on its backend, idempotent, the mode only escalates).
 */
export interface ExecutionLeases extends TreeMarkOps {
  /**
   * The tree's lease: at once when free, else once its holder releases it or its lease expires;
   * `signal` (the caller's) ends the wait with its reason, and a tree that is erased with `ExecutionError.Erased`. A lease
   * that was removed after the tree ended (#1876) is never free again: `ExecutionError.AlreadyTerminal`, at once.
   * `take` is required, here and in `tryHold`: a store names a lost holder once, at the first take after it, so a take that has
   * nothing to tell it with hides the loss from every later one (#1882).
   */
  hold(...args: [ExecutionTree, AbortSignal | undefined, LeaseTake]): Promise<HeldExecutionLease>;
  /** The tree's lease when it is free now (recovery, #265 S30); `undefined` while another holds it, or once the tree is erased. */
  tryHold(tree: ExecutionTree, take: LeaseTake): Promise<HeldExecutionLease | undefined>;
  /**
   * The tree's cancel is durable on the lease store's backend (#909): from now on every fencing
   * store refuses a new effect of the tree, in the transaction that checks the lease. Resolves once
   * written; idempotent; rejects with the store's error, nothing written. A `transition` (#1341d)
   * is the thread's history row, written in the mark's own transaction.
   */
  requestCancel(...args: CancelRequestArgs): Promise<boolean>;
  /**
   * Whether the tree's cancel is durable on the lease store's backend (#1152): the sweep's look at
   * a resting tree. A store that fails rejects.
   */
  isCancelRequested(tree: ExecutionTree): Promise<boolean>;
}

/** What takes leases, besides the store and the clock: every taker says what it does about a holder that was lost before it. */
export type LeaseTaker = Omit<LeaseTaking, "repository" | "clock">;

/** The refusal of a wait for a lease that nobody can take any more (#1876). */
const leaseRemovedError = ({ tenantId, rootExecutionId }: ExecutionTree): Error =>
  new ExecutionError.AlreadyTerminal({
    message: `execution ${rootExecutionId} is over: its lease was removed, after its retention or because nothing ever ran under its id. Nothing can continue or change it any more`,
    details: { tenantId, executionId: rootExecutionId },
  });

export function executionLeasesOf(
  repository: ExecutionLeaseRepository,
  clock: Clock,
  taker: LeaseTaker,
): ExecutionLeases {
  const heldLeases = taker.heldLeases ?? taker.events?.heldLeases;
  const taking = { ...taker, repository, clock, heldLeases };
  const take: ExecutionLeases["tryHold"] = (tree, why) => takeLease(taking, tree, why);
  return {
    tryHold: (tree, why) => freeNow(take(tree, why)),
    ...leaseMarksOf(repository),
    hold: async (tree, signal, why) => {
      const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
      for (;;) {
        signal?.throwIfAborted();
        const watch = leaseReleases.watch(key);
        try {
          const held = await take(tree, why);
          if (held !== undefined) return held;
          if ((await repository.isLeaseRemoved?.(tree)) === true) throw leaseRemovedError(tree);
          await watch.wait((waiting) => clock.sleep(RETRY_EVERY, waiting), signal);
        } finally {
          watch.close();
        }
      }
    },
  };
}

/** The tree's lease when the store gives it, renewed and watched in the background until released. */
async function takeLease(
  taking: LeaseTaking,
  tree: ExecutionTree,
  take: LeaseTake,
): Promise<HeldExecutionLease | undefined> {
  const { repository, clock, events } = taking;
  if (await isOver(take)) return undefined;
  const sentAt = sentAtOf(clock);
  const initial = await acquiredUnlessErased(repository, tree, EXECUTION_LEASE);
  if (initial === undefined) return undefined;
  const noted = await lossNoted(taking, tree, initial, take);
  if (noted === undefined) return undefined;
  // the work ended while the store was asked (#520): the lease goes back unused, nothing recorded
  if (await isOver(take)) {
    await givenBack(repository, tree, initial);
    return undefined;
  }
  const held = new HeldLease(taking, tree, initial, { sentAt, take });
  held.reading = noted.reading;
  take.onTaken?.(held.taken);
  // the report reads the checkpoint: not one that holders died at, one after another
  const isUnread = held.reading?.streak !== undefined;
  await reportTake(events, initial, isUnread ? unreadTakeOf(take) : take);
  return held;
}

/** Whether the work `take` would move is already over (#520); a read that fails is not. */
const isOver = async (take: LeaseTake): Promise<boolean> =>
  // Stryker disable next-line ArrowFunction: a failed read's `undefined` is not `true` either, so it is not over as with `false`
  (await take.isOver?.().catch((): boolean => false)) === true;

/**
 * Which takes of a tree's lease are takeovers, and their record in the audit log (#501); the
 * recording itself (`audit-log.ts`) is not in the root import: an instance starts loading it
 * when it builds its audit log, so a takeover never waits for a module.
 */

/**
 * Why a site takes a tree's lease, for the audit log (#501): a take is reported as a takeover when
 * the store names the holder whose lease expired (`takenOverFrom`), and at every take of a site
 * that continues a tree another pass was moving (`isTakeover`: the recovery sweep, a remote child's
 * reclaim, its holder's after a yield) — there `previousHolder…` only when the store names it.
 */
export interface LeaseTake extends TakenAfterLoss {
  readonly reason: LeaseTakeoverReason;
  readonly isTakeover?: boolean;
  /** The holder reads the tree next, and says so when it has (`HeldExecutionLease.reading`): a death in between is counted (#1878). */
  readonly isReading?: boolean | undefined;
  /** The tree's root when the lease is a remote child's own; default the lease's execution. */
  readonly rootExecutionId?: string;
  /** The tree's head checkpoint, read only when the take is reported. */
  readonly checkpointIdOf?: () => Promise<string | undefined>;
  /** The `traceparent` of the span the lost pass got to (#1611), read from the head checkpoint only when the take is reported. */
  readonly traceparentOf?: () => Promise<string | undefined>;
  /** Told the lease's token and the one it took over from when the take succeeded (#1611): what the pass links its trace to the lost one with. */
  readonly onTaken?: (taken: LeaseTaken) => void;
  /**
   * Whether the work the lease would move is already over (#520) — a child's queue row no longer
   * the claim taken over, a root's record no longer running: asked before the store and again once
   * it gave the lease. Over → no lease asked for, or the one given released at once, and no
   * takeover recorded. A read that fails counts as not over.
   */
  readonly isOver?: () => Promise<boolean>;
}

/** What takes a tree's lease: the store, the clock and the instance's audit log. */
export interface LeaseTaking {
  readonly repository: ExecutionLeaseRepository;
  readonly clock: Clock;
  readonly events?: AuditLogWriter | undefined;
  /** Aborted when the instance's stop interrupts what still runs: no release waits past it (#508). */
  readonly stopping?: AbortSignal | undefined;
  /** What the holder takes off each answer's `remaining` (#533); absent: `LEASE_SAFETY_MARGIN`. */
  readonly safetyMargin?: Milliseconds | undefined;
  /** Where the holder counts itself while it holds the lease (#485); absent = not counted. */
  readonly heldLeases?: HeldLeases | undefined;
  /**
   * What a take after a lost holder does when the take itself does not say (#1850, `TakenAfterLoss`). Required: the loss is
   * told to one take only, and a taker that gave such a lease back as usual would hide it from the holder after it.
   */
  readonly onLost: (tree: ExecutionTree, isUnreadable: boolean) => Promise<void>;
  /** The queue whose row the holder marks while its run only waits for remote children (#1616); absent = none. */
  readonly waitingRows?: MarkedRows | undefined;
  /** Where a holder that abandons its lease says that it lives (#1878); absent = nowhere. */
  readonly keepGivenUp?: KeepGivenUp | undefined;
  /** Where a take after a lost holder writes down that the tree is read (#1878); absent = nowhere. */
  readonly noteReading?: NoteReading | undefined;
}

export type { HeadCheckpoint, HeadCheckpointReader, RootCheckpoints, RootThreadConfig };

/**
 * The take of a root's lease for `reason`, its head checkpoint read only when the take is reported
 * (the root's own thread: its `runId`, under the tree's tenant: a tenant-scoped saver reads nothing under another).
 */
export const rootTakeOf = (
  checkpoints: RootCheckpoints | undefined,
  tree: { readonly runId: string; readonly tenantId: string },
  reason: LeaseTakeoverReason,
  isTakeover = false,
): LeaseTake => ({
  reason,
  isTakeover,
  ...(checkpoints === undefined
    ? {}
    : {
        checkpointIdOf: async () => (await headOf(checkpoints, tree))?.checkpoint.id,
        traceparentOf: async () => traceparentOfHead(await headOf(checkpoints, tree)),
      }),
});
