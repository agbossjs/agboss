import { treeKeyOf } from "./in-memory-database.js";
import { isMirrored } from "./in-memory-wake-clauses.js";
import { unfinishedErasuresIn } from "./in-memory-demand.js";
import type { ClaimedExecution, TreeGone } from "./tree-gone.js";
import type { Milliseconds } from "../units/index.js";
import { compareText } from "./in-memory-erase.js";
import { ErasureStatus, isUnfinishedErasure } from "./execution-erasure.js";
import type {
  ActorRewriteRecord,
  ErasureCancelOutcome,
  ErasureJob,
  ErasureOpen,
  ErasureScope,
  ScopedTreePage,
  TreeKeys,
} from "./execution-erasure.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { EndedTree } from "./execution-audit-log.repository.js";
import { forgetErasureRefusalsIn } from "./in-memory-wake-refusals.js";
import {
  deleteInMemoryEndedTrees,
  type InMemoryEndedTreeCursor,
} from "./in-memory-ended-tree-gc.js";
import { forksInMemory } from "./in-memory-fork-claims.js";
import { lazyLoad } from "./clock.js";
import type { IsSweepOver } from "./expiry.js";
import type { HoldsDataOfEach } from "./tree-data-probe.js";
import { InMemoryHoldLeases } from "./in-memory-hold-leases.js";
import {
  closedInMemoryUnused,
  cancelledInMemoryErasure,
  isInMemoryFenceCollected,
  isInMemoryLeaseEnded,
  markedInMemoryErased,
  inMemoryTreeGone,
} from "./in-memory-erasure-reach.js";
import {
  claimedInMemoryJob,
  finishedInMemoryJob,
  openedInMemoryErasure,
  savedInMemoryJobState,
  scopedInMemoryTrees,
} from "./in-memory-erasure.js";

/** An erasure job as stored in memory, with its runner's lease (#1471). */
export interface ErasureJobRow {
  readonly job: ErasureJob;
  readonly leaseUntil: number;
}

/** The erasure state of the in-memory lease store (#1471): the base of `InMemoryExecutionLeaseRepository`. */
export abstract class InMemoryErasureLeases extends InMemoryHoldLeases {
  readonly #endedCursor: InMemoryEndedTreeCursor = {};
  /** Where the last ask of the GC of fence rows stopped (#1689). */
  readonly #fenceCursor: { position?: { readonly endedAt: number; readonly key: string } } = {};

  override deleteEndedTreeMetadataBefore(
    cutoff: Date,
    limit: number,
    isEnded: EndedTree,
    isOver?: IsSweepOver,
  ): Promise<readonly ExecutionTree[]> {
    const cursor = this.#endedCursor;
    return deleteInMemoryEndedTrees(this.database, { cutoff, limit, isEnded, isOver, cursor });
  }

  /** The GC of ended trees' fence rows in memory (#1689, `in-memory-fence-gc.ts`). */
  override deleteCollectableFencesBefore(
    cutoff: Date,
    limit: number,
    holdsData: HoldsDataOfEach,
    isOver?: IsSweepOver,
  ): Promise<readonly ExecutionTree[]> {
    return lazyLoad(import("./in-memory-fence-gc.js")).then(({ deleteInMemoryCollectableFences }) =>
      deleteInMemoryCollectableFences(this.database, {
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
    return Promise.resolve(
      openedInMemoryErasure(this.database, request, this.clock.now().getTime()),
    );
  }

  actorRewriteOf(
    tenantId: string,
    lookupHashes: readonly string[],
  ): Promise<ActorRewriteRecord | undefined> {
    return Promise.resolve(this.database.actors.recordOf(tenantId, lookupHashes));
  }

  erasureJobOf(jobId: string): Promise<ErasureJob | undefined> {
    return Promise.resolve(this.database.erasureJobs.get(jobId)?.job);
  }

  override countUnfinishedErasures(): Promise<number> {
    return Promise.resolve(unfinishedErasuresIn(this.database, this.clock.now()));
  }

  override filterLiveLeases(trees: readonly ExecutionTree[]): Promise<ReadonlySet<string>> {
    const now = this.clock.now().getTime();
    const live = new Set<string>();
    for (const { tenantId, rootExecutionId } of trees) {
      const key = treeKeyOf(tenantId, rootExecutionId);
      const stored = this.database.executionLeases.get(key);
      if (
        stored !== undefined &&
        !stored.released &&
        !isMirrored(stored) &&
        stored.lease.expiresAt.getTime() > now
      )
        live.add(key);
    }
    return Promise.resolve(live);
  }

  override filterRetiredLeases(trees: readonly ExecutionTree[]): Promise<ReadonlySet<string>> {
    const retired = new Set<string>();
    for (const { tenantId, rootExecutionId } of trees) {
      const key = treeKeyOf(tenantId, rootExecutionId);
      if (this.database.executionLeases.get(key)?.isRetired === true) retired.add(key);
    }
    return Promise.resolve(retired);
  }

  unfinishedErasures(limit: number): Promise<readonly ErasureJob[]> {
    return Promise.resolve(
      [...this.database.erasureJobs.values()]
        .map((row) => row.job)
        .filter((job) => isUnfinishedErasure(job.status))
        .sort((a, b) => a.createdAt - b.createdAt || compareText(a.jobId, b.jobId))
        .slice(0, limit),
    );
  }

  claimErasure(jobId: string, duration: Milliseconds): Promise<ErasureJob | undefined> {
    const now = this.clock.now().getTime();
    return Promise.resolve(claimedInMemoryJob(this.database, jobId, { now, duration }));
  }

  saveErasureState(
    job: ErasureJob,
    next: { readonly status: ErasureStatus; readonly state: string },
    duration: Milliseconds,
  ): Promise<boolean> {
    const now = this.clock.now().getTime();
    return Promise.resolve(savedInMemoryJobState(this.database, job, next, { now, duration }));
  }

  finishErasure(job: ErasureJob, report: string): Promise<boolean> {
    const isFinished = finishedInMemoryJob(this.database, job, report);
    if (isFinished) forgetErasureRefusalsIn(this.database, job.jobId);
    return Promise.resolve(isFinished);
  }

  cancelErasure(jobId: string): Promise<ErasureCancelOutcome> {
    const outcome = cancelledInMemoryErasure(this.database, jobId);
    forgetErasureRefusalsIn(this.database, jobId);
    return Promise.resolve(outcome);
  }

  treesOfScope(
    scope: ErasureScope,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage> {
    return Promise.resolve(scopedInMemoryTrees(this.database, scope, page));
  }

  forksOf(
    source: ExecutionTree,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage> {
    return Promise.resolve(forksInMemory(this.database, source, page));
  }

  markErased(tree: ExecutionTree & Pick<TreeKeys, "ownerId" | "threadId">): Promise<boolean> {
    // #1689 review: a collected tree is over and holds nothing: no fence row is written for it again
    if (isInMemoryFenceCollected(this.database, tree)) return Promise.resolve(false);
    return Promise.resolve(markedInMemoryErased(this.database, tree, this.clock.now().getTime()));
  }

  override closeUnusedExecutionId(execution: ClaimedExecution): Promise<void> {
    closedInMemoryUnused(this.database, execution, this.clock.now().getTime());
    return Promise.resolve();
  }

  override isLeaseRemoved(tree: ExecutionTree): Promise<boolean> {
    return Promise.resolve(isInMemoryLeaseEnded(this.database, tree));
  }

  treeGoneOf(execution: ClaimedExecution): Promise<TreeGone | undefined> {
    return Promise.resolve(inMemoryTreeGone(this.database, execution));
  }
}
