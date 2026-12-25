import type { ExecutionTree } from "./execution-tree.repository.js";

/**
 * The vocabulary of the cluster's wake demand (#786): what the stores count so that an autoscaler starts a worker at zero
 * pods and never keeps one for work that rests. Every count obeys one rule: a row counts when a worker started now would
 * change it, and only then. Work the stores cannot say this of is not counted silently; `ClusterWakeDemand` names it.
 */

/** Which work a count is about; nothing given: every row of the store. */
export interface DemandQuery {
  /**
   * Only what needs this build (#1665): a queued root pinned to it, a queued child it launched, a tree it took last. Work
   * of no build in particular (an unpinned queued root, an erasure, a schedule) is another deployment's to be woken by.
   */
  readonly buildId?: string | undefined;
  /**
   * What the pool that runs this build takes: of the queued roots those pinned to no build or to this one, and every other
   * source whole, because the primary pool sweeps every tree. A root pinned to another build is that build's pool's; when no
   * pool can take it, it wakes nobody (`agboss.cluster.roots.unclaimable`). Never beside `buildId`, which wins.
   */
  readonly primaryBuildId?: string | undefined;
  /**
   * Only the roots of these workflows: a store shared with another application holds trees no worker of this one moves. The
   * rows of a queue are read whatever workflow they name: a claimer takes any of them.
   */
  readonly workflows?: readonly string[] | undefined;
}

/** What the records say of the roots that no instance moves (`ExecutionRecordRepository.countUnleasedRunningRoots`). */
export interface UnleasedRootCounts {
  /**
   * The roots `running` with no live lease: handed over, crashed, or answered by `app.enqueueResume` and not taken yet. One an
   * operator paused at work counts too, until a worker has written that it rests. A held one counts only when its cancel or
   * stop was requested; an erased one never does.
   */
  readonly unleasedRunningRoots: number;
  /**
   * The resting roots an operator's call died on: a cancel or a stop requested and not finished (#1152), a pause or a hold
   * lifted and the root not yet marked `running` (#1341c). No pause expires for them, so nothing else says they have work.
   */
  readonly unfinishedMoves: number;
  /**
   * The roots `running` whose lease row only mirrors a cluster's lease (`@ClusterStorage`): the database cannot say whether
   * it is live, so they are not in `unleasedRunningRoots`; the reader asks the cluster (`filterLiveLeases`).
   */
  readonly clusterLeased: readonly ExecutionTree[];
}

/** What the child queue waits for (`ChildExecutionQueueRepository.countDemand`). */
export interface ChildDemandCounts {
  /** The children `queued` for an instance to claim, those of a frozen or erased tree left out. */
  readonly queued: number;
  /** The children `running` with no live lease under a root that is `running`: the parent's wait takes them back. */
  readonly unleasedRunning: number;
  /** The children `running` whose lease row only mirrors a cluster's lease, as `UnleasedRootCounts.clusterLeased`. */
  readonly clusterLeased: readonly ExecutionTree[];
}

/** One root's open child demand, as a child queue off the database reports it (#786). */
export interface RootChildDemandSummary {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly queued: number;
  /**
   * Running children's execution IDs. A queue that sees the leases omits those known to be live
   * (non-mirrored); one that does not returns all running children's IDs.
   */
  readonly runningExecutionIds: readonly string[];
  readonly oldestQueuedAt?: Date | undefined;
}

/** One page of `ChildExecutionQueueRepository.listDemandByRoot` (#786). */
export interface ChildDemandByRootPage {
  /** May be empty before the last page: a store looks at a bounded number of roots per call, and may pass over them all. */
  readonly items: readonly RootChildDemandSummary[];
  /** Omitted on the final page, and only there. */
  readonly nextCursor?: string | undefined;
  /** Set when `runningExecutionIds` on this page hit `maxRunningIds` (e.g. a mass crash under one root). */
  readonly isTruncated?: true | undefined;
}

/** What the database says about a root whose child demand was listed off-database (#786). */
export interface ChildDemandRootState {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  /** True iff not erased, not frozen (unless cancel/stop requested), and matches `query.workflows` when given. Wake refusals do not hide queued children (#786). */
  readonly acceptsQueuedChildren: boolean;
  /** True iff record is `running`, not erased, not frozen (unless cancel/stop requested), not wake-refused for `query`, and matches `query.workflows` when given. The root's lease plays no part. */
  readonly isRunning: boolean;
}

/** One page of `listActiveTenants` on a durable queue (#1616). */
export interface ActiveTenantsPage {
  readonly items: readonly string[];
  /** Omitted on the final page. */
  readonly nextCursor?: string | undefined;
}

/** `app.readClusterDemand()`: the work of the whole application that needs a live worker, by source, read from its stores. */
export interface ClusterWakeDemand {
  /** Running roots with no live lease (`agboss.cluster.roots.unleased`). */
  readonly unleasedRunningRoots: number;
  /** Resting roots an operator's cancel, stop, unpause or lift died on. */
  readonly unfinishedMoves: number;
  /** Roots `app.enqueue` accepted and no worker began, one whose claimer died before it began included (#1614); no shadow of an experiment (#1665). */
  readonly queuedRoots: number;
  /** Children waiting for a worker (#333). */
  readonly queuedChildren: number;
  /** Children whose worker died under a running root. */
  readonly unleasedRunningChildren: number;
  /** Schedules whose slot is due (#1615); 0 while the application has none. */
  readonly dueSchedules: number;
  /** Pauses due now — an expiry, a reminder, a poll, a new send, an answer nobody took — and notices to deliver. */
  readonly duePauseActions: number;
  /** Held trees whose hold policy has something to do now (#1552): a notice, a timed cancel, a lift to try. One that waits for an operator is not counted. */
  readonly dueHoldActions: number;
  /** Erasures nobody runs (#1471). */
  readonly unfinishedErasures: number;
  /** The sum: above 0 a worker is needed, at 0 the pool may rest. When `isTruncated` is true, fail-closed to `Math.max(1, sum)`. */
  readonly totalWakeDemand: number;
  /** Set when a paged off-database child demand scan hit `childDemandMaxRoots`; omitted when all pages finished. */
  readonly isTruncated?: true | undefined;
}
