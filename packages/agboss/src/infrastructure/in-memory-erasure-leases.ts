import { unfinishedErasuresIn } from "./in-memory-demand.js";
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
import { deleteInMemoryEndedTrees } from "./in-memory-ended-tree-gc.js";
import { forgetErasureRefusalsIn } from "./in-memory-wake-refusals.js";
import { InMemoryHoldLeases } from "./in-memory-hold-leases.js";
import { cancelledInMemoryErasure, markedInMemoryErased } from "./in-memory-erasure-reach.js";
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
  override deleteEndedTreeMetadataBefore(
    cutoff: Date,
    limit: number,
    isEnded: EndedTree,
  ): Promise<readonly ExecutionTree[]> {
    return deleteInMemoryEndedTrees(this.database, { cutoff, limit, isEnded });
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

  markErased(tree: ExecutionTree & Pick<TreeKeys, "ownerId" | "threadId">): Promise<boolean> {
    return Promise.resolve(markedInMemoryErased(this.database, tree, this.clock.now().getTime()));
  }
}
