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
import {
  deleteInMemoryEndedTrees,
  type InMemoryEndedTreeCursor,
} from "./in-memory-ended-tree-gc.js";
import { lazyLoad } from "./clock.js";
import type { IsSweepOver } from "./expiry.js";
import type { HoldsDataOfEach } from "./tree-data-probe.js";
import { InMemoryHoldLeases } from "./in-memory-hold-leases.js";
import {
  closedInMemoryUnused,
  cancelledInMemoryErasure,
  isInMemoryFenceCollected,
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
    return Promise.resolve(finishedInMemoryJob(this.database, job, report));
  }

  cancelErasure(jobId: string): Promise<ErasureCancelOutcome> {
    return Promise.resolve(cancelledInMemoryErasure(this.database, jobId));
  }

  treesOfScope(
    scope: ErasureScope,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage> {
    return Promise.resolve(scopedInMemoryTrees(this.database, scope, page));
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

  treeGoneOf(execution: ClaimedExecution): Promise<TreeGone | undefined> {
    return Promise.resolve(inMemoryTreeGone(this.database, execution));
  }
}
