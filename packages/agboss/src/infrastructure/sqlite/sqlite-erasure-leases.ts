import { scrubbingOn } from "./sqlite-scrub.js";
import { EXECUTION_LEASE_DATA_MAP } from "../store-data-maps.js";
import { erasingOn } from "./sqlite-erase-by-map.js";
import type { Milliseconds } from "../../units/index.js";
import type {
  ActorRewriteRecord,
  ErasureCancelOutcome,
  ErasureJob,
  ErasureOpen,
  ErasureScope,
  ErasureStatus,
  ScopedTreePage,
  TreeKeys,
} from "../execution-erasure.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { EndedTree } from "../execution-audit-log.repository.js";
import { lazyLoad } from "../clock.js";
import type { EndedTreeCursor } from "./sqlite-ended-tree-gc.js";
import type { FenceGcCursor } from "./sqlite-fence-gc.js";
import type { IsSweepOver } from "../expiry.js";
import type { HoldsDataOfEach } from "../tree-data-probe.js";
import { sqliteImplementation } from "./sqlite-connection.js";
import { SqliteHoldLeases } from "./sqlite-hold-leases.js";
import { actorRewriteById } from "./sqlite-erasure-actors.js";
import {
  cancelledErasure,
  claimedJob,
  erasureJobById,
  finishedJob,
  openedErasure,
  savedJobState,
  unfinishedJobs,
} from "./sqlite-erasure.js";
import { forksIn } from "./sqlite-fork-claims.js";
import type { ClaimedExecution, TreeGone } from "../tree-gone.js";
import { isLeaseEnded, markedErased, scopedTrees, treeGoneIn } from "./sqlite-erasure-trees.js";
import { forgetErasureRefusals, forgetTreeRefusals } from "./sqlite-wake-refusals.js";
import { liveLeasesOn, retiredLeasesOn } from "./sqlite-lease-filters.js";
import { unfinishedErasuresOf } from "./sqlite-wake-demand.js";

/**
 * The erasure state of the SQLite lease store (#1471, ADR-0037): jobs, blocks, the trees of a scope
 * and `erased_at`, each one `BEGIN IMMEDIATE` — the base of `SqliteExecutionLeaseRepository`.
 */
export abstract class SqliteErasureLeases extends SqliteHoldLeases {
  readonly #endedCursor: EndedTreeCursor = {};
  readonly #fenceCursor: FenceGcCursor = {};

  override deleteEndedTreeMetadataBefore(
    cutoff: Date,
    limit: number,
    isEnded: EndedTree,
    isOver?: IsSweepOver,
  ): Promise<readonly ExecutionTree[]> {
    // the loaded function serves each of its groups of statements itself (`connection.serve`)
    return lazyLoad(import("./sqlite-ended-tree-gc.js")).then(({ deleteEndedTrees }) =>
      deleteEndedTrees(this.connection, {
        cutoff,
        limit,
        isEnded,
        isOver,
        cursor: this.#endedCursor,
      }),
    );
  }

  /** The GC of ended trees' fence rows on the file (#1689, `sqlite-fence-gc.ts`), going on where the last look stopped. */
  override deleteCollectableFencesBefore(
    cutoff: Date,
    limit: number,
    holdsData: HoldsDataOfEach,
    isOver?: IsSweepOver,
  ): Promise<readonly ExecutionTree[]> {
    return lazyLoad(import("./sqlite-fence-gc.js")).then(({ deleteCollectableFences }) =>
      deleteCollectableFences(this.connection, {
        cutoff,
        now: () => this.clock.now(),
        limit,
        holdsData,
        isOver,
        cursor: this.#fenceCursor,
      }),
    );
  }

  openErasure(request: ErasureOpen): Promise<ErasureJob> {
    const now = this.clock.now().getTime();
    return Promise.resolve(
      this.connection.transaction(() => openedErasure(this.connection.database, request, now)),
    );
  }

  actorRewriteOf(
    tenantId: string,
    lookupHashes: readonly string[],
  ): Promise<ActorRewriteRecord | undefined> {
    return Promise.resolve(actorRewriteById(this.connection.database, tenantId, lookupHashes));
  }

  erasureJobOf(jobId: string): Promise<ErasureJob | undefined> {
    return Promise.resolve(erasureJobById(this.connection.database, jobId));
  }

  override countUnfinishedErasures(): Promise<number> {
    return Promise.resolve(
      unfinishedErasuresOf(this.connection.database, this.clock.now().getTime()),
    );
  }

  override filterLiveLeases(trees: readonly ExecutionTree[]): Promise<ReadonlySet<string>> {
    return Promise.resolve(
      liveLeasesOn(this.connection.database, this.clock.now().getTime(), trees),
    );
  }

  override filterRetiredLeases(trees: readonly ExecutionTree[]): Promise<ReadonlySet<string>> {
    return Promise.resolve(retiredLeasesOn(this.connection.database, trees));
  }

  unfinishedErasures(limit: number): Promise<readonly ErasureJob[]> {
    return Promise.resolve(unfinishedJobs(this.connection.database, limit));
  }

  claimErasure(jobId: string, duration: Milliseconds): Promise<ErasureJob | undefined> {
    const now = this.clock.now().getTime();
    return Promise.resolve(
      this.connection.transaction(() =>
        claimedJob(this.connection.database, jobId, { now, duration }),
      ),
    );
  }

  saveErasureState(
    job: ErasureJob,
    next: { readonly status: ErasureStatus; readonly state: string },
    duration: Milliseconds,
  ): Promise<boolean> {
    const now = this.clock.now().getTime();
    return Promise.resolve(
      this.connection.transaction(() =>
        savedJobState(this.connection.database, job, next, { now, duration }),
      ),
    );
  }

  finishErasure(job: ErasureJob, report: string): Promise<boolean> {
    return Promise.resolve(
      this.connection.transaction(() => {
        const isFinished = finishedJob(this.connection.database, job, report);
        if (isFinished) forgetErasureRefusals(this.connection.database, job.jobId);
        return isFinished;
      }),
    );
  }

  cancelErasure(jobId: string): Promise<ErasureCancelOutcome> {
    return Promise.resolve(
      this.connection.transaction(() => {
        const outcome = cancelledErasure(this.connection.database, jobId);
        forgetErasureRefusals(this.connection.database, jobId);
        return outcome;
      }),
    );
  }

  treesOfScope(
    scope: ErasureScope,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage> {
    return Promise.resolve(scopedTrees(this.connection.database, scope, page));
  }

  forksOf(
    source: ExecutionTree,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage> {
    return Promise.resolve(forksIn(this.connection.database, source, page));
  }

  markErased(tree: ExecutionTree & Pick<TreeKeys, "ownerId" | "threadId">): Promise<boolean> {
    const now = this.clock.now().getTime();
    return Promise.resolve(
      this.connection.transaction(() => {
        forgetTreeRefusals(this.connection.database, tree);
        return markedErased(this.connection.database, tree, now);
      }),
    );
  }

  /** An id nothing ran under (#1689, `sqlite-unused-id.ts`): served again after the await, like every statement behind one. */
  override async closeUnusedExecutionId(execution: ClaimedExecution): Promise<void> {
    const { closedUnused } = await lazyLoad(import("./sqlite-unused-id.js"));
    const now = this.clock.now().getTime();
    await this.connection.serve(() => {
      this.connection.transaction(() => {
        closedUnused(this.connection.database, execution, now);
      });
    });
  }

  override isLeaseRemoved(tree: ExecutionTree): Promise<boolean> {
    return this.connection.serve(() => isLeaseEnded(this.connection.database, tree));
  }

  treeGoneOf(execution: ClaimedExecution): Promise<TreeGone | undefined> {
    return this.connection.serve(() => treeGoneIn(this.connection.database, execution));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection, EXECUTION_LEASE_DATA_MAP);

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);
}

sqliteImplementation(SqliteErasureLeases);
