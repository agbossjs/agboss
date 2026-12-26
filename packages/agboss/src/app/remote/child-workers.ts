import type { ExecutionLeases, HeldExecutionLease } from "../execution-leases.js";
import type { ChildClaimEligibility } from "../../infrastructure/child-claim.js";
import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../../infrastructure/clock.js";
import type { ExecutionRecordRepository } from "../../infrastructure/execution-record.repository.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import { SWEEP_EVERY } from "../../infrastructure/recovery.js";
import { remoteChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { ChildPlacement } from "../../flow/child-placement.js";
import type { StepCapacity } from "../step-slots.js";
import { childRoomOf, isDepthFull, whenRoomIsLeft } from "./child-room.js";
import { claimedChild } from "./queue-reads.js";
import { isSameRunningClaim } from "./child-registry.js";
import { takeChildLease } from "./child-take.js";
import { reclaimedLease } from "./child-takeover.js";
import { executeClaimed } from "./claimed-child-run.js";
import type { QueuedChildParts } from "./queued-child-failure.js";
import { ChildQueueWatch } from "./child-queue-watch.js";
import { LookPacing, requeuedClaim, requeueIfStillClaimed } from "./look-pacing.js";
import { orReleased } from "../lease-guard.js";
import { inNobodysCall } from "./nobodys-call.js";
import { childGivenBack, releasedUnlessUsed } from "./pre-held.js";
import type { QueueFairnessWiring } from "./queue-fairness-wiring.js";
import { ReclaimPacing } from "./reclaim-pacing.js";

/**
 * The claims of one application instance (#333 PR 2, PR 4, S5, S7, S9): it claims queued children
 * while it has a free step slot (#332) — at once when a child is queued in this process or the
 * store's watch wakes it (#777: a child queued in another process), and at every sweep
 * (`SWEEP_EVERY`), which claims whatever a lost wake-up left queued. Each claimed child runs under a 30 s
 * lease in `ExecutionLeaseRepository` (`(tenantId, childExecutionId)`) on its own thread; a crash
 * or a graceful stop past `shutdownTimeout` (S7) leaves the queue row `Running` so a live worker
 * reclaims it once its lease is free and continues it from its last checkpoint.
 */

export interface ChildWorkerParts extends QueuedChildParts {
  readonly queue: ChildExecutionQueueRepository;
  readonly leases: ExecutionLeases;
  /** The roots' records: a claimed child stops once its root's is terminal (#1892). */
  readonly records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">;
  readonly clock: Clock;
  readonly capacity?: StepCapacity | undefined;
  readonly interruption: AbortSignal;
  /**
   * What this instance's build may claim (#1465, ADR-0043), read at each claim: the allowlist of `(snapshotHash, entryKey)`
   * and its rank, which the store's atomic claim keeps to. Absent: an instance with no build of its own claims as before.
   */
  readonly eligibility?: (() => Promise<ChildClaimEligibility>) | undefined;
  /** The tenants' share of the queue (#1616): the claim's fairness and caps, and what is counted when a cap holds rows back. */
  readonly fairness?: QueueFairnessWiring | undefined;
}

export interface ChildWorkers {
  stop(): Promise<void>;
}

/** What a claim came to: its lease was another's, its tree let nothing start, or the child's pass was run. */
type ClaimEnd = "refused" | "barred" | "ran";

class Workers implements ChildWorkers {
  readonly #stopped = new AbortController();
  /** The claimed children at work here, by tree key: each one's queue row and its run. */
  readonly #running = new Map<string, QueuedChildExecution & { readonly done: Promise<void> }>();
  readonly #preHeld = new Map<string, HeldExecutionLease>();
  readonly #reclaiming = new Set<string>();
  readonly #onQueued: () => void;
  readonly #unsubscribe: () => void;
  readonly #loop: Promise<void>;
  #looking: Promise<void> | undefined;
  #asked = 0;
  readonly #watch: ChildQueueWatch;
  readonly #pacing: LookPacing;
  readonly #reclaims: ReclaimPacing;

  constructor(private readonly parts: ChildWorkerParts) {
    this.#pacing = new LookPacing(parts.clock, this.#stopped.signal);
    this.#reclaims = new ReclaimPacing(parts.clock);
    // the hints call back inside the call that queued or awaits a child: a claim gets nothing of its context (#1865)
    this.#onQueued = inNobodysCall(() => void this.#look());
    const unq = remoteChildSignals.onQueued(this.#onQueued);
    const unp = parts.fairness?.whenPlaceFreed(this.#onQueued);
    const unr = remoteChildSignals.onRunning(
      inNobodysCall((row: QueuedChildExecution, isAnew: boolean) => {
        if (isAnew) this.#reclaims.forget(treeKeyOf(row.tenantId, row.executionId));
        void this.#reclaim(row);
      }),
    );
    const onRoom = inNobodysCall(() => void this.#look(true));
    const unw = whenRoomIsLeft(parts.capacity, this.#running, onRoom);
    this.#unsubscribe = () => {
      unq();
      unp?.();
      unr();
      unw();
    };
    this.#watch = new ChildQueueWatch(parts.queue, this.#onQueued, parts.log);
    this.#loop = this.#sweep();
  }

  async stop(): Promise<void> {
    this.#stopped.abort();
    this.#unsubscribe();
    await this.#loop;
    await this.#watch.close();
    // a look a wake-up began: it may hold a claim, which it gives back
    await this.#looking;
    await Promise.allSettled([...this.#running.values()].map((child) => child.done));
  }

  async #sweep(): Promise<void> {
    while (!this.#stopped.signal.aborted) {
      await this.#watch.open();
      await this.#look();
      await this.parts.clock.sleep(SWEEP_EVERY, this.#stopped.signal);
    }
  }

  #room(): number {
    return childRoomOf(this.parts.capacity, this.#running);
  }

  /**
   * A look now, or — within the backoff of a refused take — one when it ends (a wake-up is never skipped). `force`: this instance has room
   * again, a child of its own ended or began to wait. That is told once for each, so no two instances wake each other without end.
   */
  #look(force = false): Promise<void> {
    const deferred = force ? undefined : this.#pacing.deferred(() => this.#look());
    if (deferred !== undefined) return deferred;
    this.#asked += 1;
    this.#looking ??= this.#drainLooks();
    return this.#looking;
  }

  /** The looks asked for, one after another; it ends in the same turn as its last check, so a look asked right then starts the next. */
  async #drainLooks(): Promise<void> {
    try {
      while (this.#asked > 0 && !this.#stopped.signal.aborted) {
        this.#asked = 0;
        await this.#claimAll();
      }
    } finally {
      this.#looking = undefined;
    }
  }

  async #claimAll(): Promise<void> {
    while (!this.#stopped.signal.aborted && this.#room() > 0) {
      const claimed = await claimedChild(this.parts);
      if (claimed === undefined) return;
      if (this.#pacing.isStopped()) return childGivenBack(this.parts, claimed, this.#onQueued);
      if (this.#isLeftToOthers(claimed))
        // not written: a claimed row with no lease, which any instance reclaims
        return this.#putBack(claimed).catch(() => undefined);
      this.#start(claimed);
    }
  }

  /** Whether the instance has enough children of the row's depth; one it reclaimed, whose lease it holds, is its own. */
  #isLeftToOthers({ tenantId, executionId, depth }: QueuedChildExecution): boolean {
    if (this.#preHeld.has(treeKeyOf(tenantId, executionId))) return false;
    return isDepthFull(this.parts.capacity, this.#running, depth);
  }

  /** The claimed row is queued again, and no look finds it before the backoff has passed. */
  async #putBack(row: QueuedChildExecution): Promise<void> {
    this.#pacing.refused(treeKeyOf(row.tenantId, row.executionId));
    this.parts.fairness?.putBack("child", row);
    await requeueIfStillClaimed(this.parts.queue, row, this.#onQueued);
  }

  #start(row: QueuedChildExecution): void {
    const key = treeKeyOf(row.tenantId, row.executionId);
    this.parts.fairness?.entered(row);
    const stopClaiming = remoteChildSignals.enterClaim(key);
    const finish = (end: ClaimEnd): void => {
      this.#running.delete(key);
      this.parts.fairness?.left(row);
      // nothing started on a frozen tree (#1882): its parent looks again in its own time, never at once
      if (end !== "barred") remoteChildSignals.ended(key);
      if (end !== "refused") void this.#look(true);
    };
    const done = this.#run(row, stopClaiming).then(finish, () => {
      finish("refused");
    });
    this.#running.set(key, { ...row, done });
  }

  async #run(row: QueuedChildExecution, stopClaiming: () => void): Promise<ClaimEnd> {
    const { tenantId, executionId } = row;
    const key = treeKeyOf(tenantId, executionId);
    let lease = this.#preHeld.get(key);
    this.#preHeld.delete(key);
    try {
      lease ??= await takeChildLease(this.parts, row, false);
    } finally {
      stopClaiming();
    }
    if (lease === undefined) {
      await this.#putBack(row);
      return "refused";
    }
    if (!(await executeClaimed(this.parts, row, lease))) return "barred";
    // Stryker disable next-line StringLiteral: equivalent: ClaimEnd is only compared with "barred" and "refused", so "ran" and "" behave identically
    return "ran";
  }

  #canReclaim(key: string): boolean {
    if (this.#stopped.signal.aborted || this.#room() <= 0) return false;
    if (this.#running.has(key) || this.#reclaiming.has(key)) return false;
    if (this.#reclaims.isWaiting(key)) return false;
    // a child that waits for its own remote children keeps its lease, yielded in the store (#516)
    return !remoteChildSignals.isClaiming(key);
  }

  async #reclaim(row: QueuedChildExecution): Promise<void> {
    const { tenantId, executionId } = row;
    const key = treeKeyOf(tenantId, executionId);
    if (!this.#canReclaim(key)) return;
    this.#reclaiming.add(key);
    try {
      const current = await this.parts.queue
        .findByTenantIdAndExecutionId(tenantId, executionId)
        .catch(() => undefined);
      if (!isSameRunningClaim(current, row)) return;
      const lease = await reclaimedLease(this.parts, current);
      if (lease === undefined) return;
      this.#reclaims.reclaimed(key);
      // the claim moved on since the take (#520), or its tree ended: the lease goes back, never held unused
      if (!(await orReleased(lease, () => requeuedClaim(this.parts, current)))) {
        await lease.release();
        return;
      }
      this.#preHeld.set(key, lease);
      // an isolated child is forked again by a supervisor, which this look does not reach (#1286b)
      if (current.placement === ChildPlacement.IsolatedWorker)
        remoteChildSignals.queued(this.#onQueued);
      await this.#look(true);
      // #720: kept for this look's own claim only — a child it did not start gets its lease back
      await releasedUnlessUsed(this.#preHeld, key, lease);
    } catch (error) {
      // a signal asked for it (#1609): no caller hears a store that fails, the child is left to a later look
      const text = `the running child ${executionId} could not be reclaimed: ${String(error)}`;
      this.parts.log.warn("child-queue.failed", text, { executionId, tenantId });
    } finally {
      this.#reclaiming.delete(key);
    }
  }
}

export const startChildWorkers = (parts: ChildWorkerParts): ChildWorkers => new Workers(parts);
