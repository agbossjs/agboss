import type { HoldActionPlan } from "./execution-hold.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { DemandQuery } from "./wake-demand.js";
import type {
  RefusedWork,
  WaitingKind,
  WaitingPage,
  WakeRefusal,
  WakeRow,
} from "./wake-refusals.js";

/** What the lease store says of the wake demand (#786) and keeps for it: the part of `ExecutionLeaseRepository` a pool at zero reads. */
export abstract class WakeDemandLeases {
  /**
   * Keeps when the hold policy acts on the tree next (#786), so that a pool at zero is woken then: on the fence row
   * (`hold_action_at`), only while the tree is held at `plan.holdEpoch` with no lift latched, else a no-op. A hold just raised
   * is due at its `heldAt` (somebody is to be told), and a lift or an erasure clears the instant. Optional until every store
   * has it.
   */
  planHoldAction?(tree: ExecutionTree, plan: HoldActionPlan): Promise<void>;
  /**
   * The held trees whose policy has something to do now (#786): `hold_action_at` came on the store's clock, no lift latched,
   * the tree not erased and its root recorded. Optional until every store has it.
   */
  countDueHoldActions?(query?: DemandQuery): Promise<number>;
  /**
   * What `row` is now, for a refusal to name (#786): the epoch of a root's lease, the instant a pause or a notice is due by, the
   * epoch of an erasure. Read before the row is looked at. `undefined` when it is gone. Optional until every store has it.
   */
  wakeVersionOf?(row: WakeRow): Promise<string | undefined>;
  /**
   * Keeps that a worker looked at a row and did not do it (#786), so that the wake demand leaves it out until the next attempt; no
   * claim, sweep or listing reads it. Atomic: nothing is written, and the answer is `false`, when the row is no more what
   * `refusal.version` says. A refusal of the same version that still hides the row is left as it is.
   */
  refuseWake?(refusal: WakeRefusal): Promise<boolean>;
  /**
   * The rows of `kind` that the demand of `query` counts, a page at a time (#786): what a worker that has claimed all it may is left
   * with, and refuses. Never a refused one, so a second look finds nothing.
   */
  findWaitingRows?(
    kind: WaitingKind,
    page: {
      readonly query: DemandQuery;
      readonly limit: number;
      readonly after?: string | undefined;
    },
  ): Promise<WaitingPage>;
  /** The work that is hidden now, by kind and reason, over all builds (#786). */
  countRefusedWork?(): Promise<readonly RefusedWork[]>;
  /** Removes the refusals of builds the application no longer lists and of rows that are gone or moved on (#786); how many. */
  sweepWakeRefusals?(): Promise<number>;
  /** The unfinished erasures a runner may claim now (#786): none is under a live runner's lease. Optional until every store has it. */
  countUnfinishedErasures?(): Promise<number>;
  /**
   * Of `trees`, those whose lease is live in the cluster, as `treeKeyOf` names them (#786). Only a lease store over a cluster
   * has it, when its coordinator does: a database's lease rows say it themselves.
   */
  filterLiveLeases?(trees: readonly ExecutionTree[]): Promise<ReadonlySet<string>>;
  /**
   * Of `trees`, those whose lease is retired (`released = 3`), each as `${tenantId}\u0000${rootExecutionId}` (#786):
   * one batched read, never one round trip per child. Used when counting dead running children listed by a queue
   * that cannot see leases itself so a retired child never counts as dead work.
   */
  filterRetiredLeases?(trees: readonly ExecutionTree[]): Promise<ReadonlySet<string>>;
}
