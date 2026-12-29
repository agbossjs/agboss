import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import type { QueuedRootExecution } from "../../infrastructure/root-execution-queue.repository.js";
import { SWEEP_EVERY } from "../../infrastructure/recovery.js";
import { WakeRefusalReason } from "../../infrastructure/wake-refusals.js";
import { seconds } from "../../units/index.js";
import type { QueuedRootEnd } from "../queued-root-end.js";
import { waitForAbleOf } from "../queued-wait.js";
import { claimRoomOf } from "../step-slots.js";
import { releasedPins } from "./root-pins.js";
import { claimedByLook } from "./root-claim-look.js";
import { childrenWait } from "./children-wait.js";
import { RootHoldBack, type HeldBecause } from "./root-hold-back.js";
import { QueuedLeftovers } from "./root-leftovers.js";
import { RootQueueWatch } from "./root-queue-watch.js";
import { LookPacing } from "./look-pacing.js";
import { BlockedRoots } from "./root-skips.js";
import { requeuedStuckRoots, rootGivenBack } from "./root-stuck.js";
import { endOfUnknownWorkflow } from "./root-unknown-workflow.js";
import type { RootWorkerParts } from "./root-worker-parts.js";

export type { RootWorkerParts } from "./root-worker-parts.js";

/**
 * The root claims of one application instance (#1614, ADR-0045): it claims queued roots (`depth = 1`) while it has a free step
 * slot (#332), and only while no child (`depth >= 2`) that it could claim now waits in the child queue — the children of the trees already running
 * come first, so a parent waiting on an `AnyWorker` child never deadlocks behind a queued root. It looks at once when a root
 * is queued in this process (#1865) or the store's watch wakes it, and at every sweep (`SWEEP_EVERY`), which claims whatever a lost
 * wake-up left queued and puts back a `Running` row whose worker died before it began the root. A claimed root runs under
 * its tree's 30 s lease (`run-queued-root.ts`); a crash leaves the row `Running` and the tree's record where the recovery
 * sweep continues it.
 */

/** How soon the claim looks again after it yielded to a queued child. */
const YIELD_RECHECK = seconds(1);

export interface RootWorkers {
  stop(): Promise<void>;
}

class Workers implements RootWorkers {
  readonly #stopped = new AbortController();
  /** The claimed roots at work here, by tree key: each one's row and its run. */
  readonly #running = new Map<string, QueuedRootExecution & { readonly done: Promise<void> }>();
  readonly #pacing: LookPacing;
  readonly #watch: RootQueueWatch;
  readonly #heldBack: RootHoldBack;
  readonly #blocked: BlockedRoots;
  readonly #loop: Promise<void>;
  /** Ends the looks at a place freed under a cap (#1616). */
  readonly #unsubscribe: (() => void) | undefined;
  #looking: Promise<void> | undefined;
  #asked = 0;
  #isRechecking = false;

  constructor(private readonly parts: RootWorkerParts) {
    this.#pacing = new LookPacing(parts.clock, this.#stopped.signal);
    this.#blocked = new BlockedRoots(parts);
    this.#heldBack = new RootHoldBack(parts, this.#stopped.signal, () => void this.#look());
    const onQueued = (): void => {
      this.#heldBack.woken(() => void this.#look());
    };
    this.#watch = new RootQueueWatch(parts.queue, onQueued, parts.log);
    // told inside the call that left the place: a claim gets nothing of its context (#1865)
    this.#unsubscribe = parts.fairness?.whenPlaceFreed(() => void this.#look());
    this.#loop = this.#sweep();
  }

  async stop(): Promise<void> {
    this.#stopped.abort();
    this.#unsubscribe?.();
    await this.#loop;
    await this.#watch.close();
    // a look a wake-up began: it may hold a claim, which it gives back
    await this.#looking;
    await Promise.allSettled([...this.#running.values()].map((root) => root.done));
    await this.#heldBack.settled();
  }

  async #sweep(): Promise<void> {
    const leftovers = new QueuedLeftovers(this.parts, (name) => this.parts.runners.has(name));
    while (!this.#stopped.signal.aborted) {
      await this.#watch.open();
      await this.#look();
      await requeuedStuckRoots(this.parts, this.#heldBack.and(this.#running.keys()));
      await leftovers.look();
      await releasedPins(this.parts);
      await this.parts.clock.sleep(SWEEP_EVERY, this.#stopped.signal);
    }
  }

  /** The roots it may claim now: each claimed root counted once, by its slot or its claim (#767). */
  #room(): number {
    return claimRoomOf(this.parts.capacity, this.#running.values());
  }

  /** A look now, or — within the backoff of a refused take — one when it ends (a wake-up is never skipped). */
  #look(): Promise<void> {
    return this.#pacing.deferred(() => this.#look()) ?? this.#askedLook();
  }

  /** A look made now: asked once more, and run by the drain that is at work or by a new one. */
  #askedLook(): Promise<void> {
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
    // within the backoff of a refused take the loop claims no more: it would take back the row just put in the queue
    while (!this.#pacing.isStopped() && this.#room() > 0) {
      if (this.#pacing.isHeldOff || this.#heldBack.isFull) return;
      if (await childrenWait(this.parts)) {
        this.#recheckSoon();
        return;
      }
      if (this.#pacing.isStopped()) return;
      const claimed = await this.#claim();
      if (claimed === undefined) return;
      if (this.#pacing.isStopped()) return rootGivenBack(this.parts, claimed);
      this.#start(claimed);
    }
  }

  /** The claim yielded to a child: it looks again shortly, once, until no child waits. */
  #recheckSoon(): void {
    if (this.#isRechecking) return;
    this.#isRechecking = true;
    void this.parts.clock
      .sleep(YIELD_RECHECK, this.#stopped.signal)
      .then(() => {
        this.#isRechecking = false;
        void this.#look();
      })
      // stopped: the sleep is cut short and there is no look to make
      .catch(() => undefined);
  }

  #claim(): Promise<QueuedRootExecution | undefined> {
    return claimedByLook(this.parts, this.#blocked);
  }

  #start(row: QueuedRootExecution): void {
    const key = treeKeyOf(row.tenantId, row.executionId);
    this.parts.fairness?.entered(row);
    const finish = (ran: boolean): void => {
      this.#running.delete(key);
      this.parts.fairness?.left(row);
      if (ran) void this.#look();
    };
    const done = this.#run(row, key).then(
      () => {
        finish(true);
      },
      async (error: unknown) => {
        // the row stays `Running`: a look at the sweep puts it back when its record never left `queued`
        const text = `root ${row.executionId} could not be run: ${String(error)}`;
        this.#warn("root-queue.run-failed", row, text);
        if (!this.#stopped.signal.aborted) await this.parts.onLeft?.(row, WakeRefusalReason.Failed);
        finish(false);
      },
    );
    this.#running.set(key, { ...row, done });
  }

  async #run(row: QueuedRootExecution, key: string): Promise<void> {
    const runner = this.parts.runners.get(row.workflow);
    if (runner === undefined) {
      const text = `${row.workflow} is not a workflow of this application`;
      const end = await endOfUnknownWorkflow(this.parts, row);
      if (end === undefined) this.#heldBack.hold(row, this.#refused(row, text));
      else await this.#answered(row, key, end);
      return;
    }
    await this.#answered(row, key, await runner(row));
  }

  async #answered(
    row: QueuedRootExecution,
    key: string,
    end: QueuedRootEnd | undefined,
  ): Promise<void> {
    const { tenantId, executionId } = row;
    // handed over mid-run: the row stays `Running` and the recovery sweep continues the tree
    if (end === undefined) return;
    switch (end.kind) {
      case "ended":
        this.#heldBack.forget(key);
        await this.parts.queue.completeByTenantIdAndExecutionId(tenantId, executionId, end.status);
        if (end.unrecorded !== undefined)
          this.#warn(
            "root-queue.ended-unrun",
            row,
            `root ${executionId} was not run by this worker; it may have run before. Its row ended ${end.status}: ${end.unrecorded}`,
          );
        return;
      case "left":
      case "locked":
        // put back at once, never held: the instance that can take the lease must find the row
        if (end.kind === "locked") this.#pacing.refused(key);
        await this.#requeue(row);
        return;
      case "unstarted":
        this.#heldBack.hold(row, end);
        return;
      case "unreadable": {
        const text = `the payload of root ${executionId} cannot be opened by this instance`;
        this.#heldBack.hold(row, this.#refused(row, text));
        return;
      }
    }
  }

  /** A root this instance leaves to another, until it has waited for one as long as it may. */
  #refused(row: QueuedRootExecution, text: string): HeldBecause {
    const wait = String(waitForAbleOf(this.parts.codec) / 1000);
    return {
      kind: "refused",
      text: `${text}: it is left to another one, and ends failed once it has waited ${wait} s in the queue`,
      onLeft: () => this.parts.onLeft?.(row, WakeRefusalReason.Blocked) ?? Promise.resolve(),
    };
  }

  #warn(code: string, { executionId, tenantId }: QueuedRootExecution, text: string): void {
    this.parts.log.warn(code, text, { executionId, tenantId });
  }

  /** Puts a claimed root back in the queue, only while it is still this claim. */
  async #requeue(row: QueuedRootExecution): Promise<void> {
    if (row.claimedAt === undefined) return;
    this.parts.fairness?.putBack("root", row);
    await this.parts.queue.requeueIfClaimed(row.tenantId, row.executionId, row.claimedAt);
  }
}

export const startRootWorkers = (parts: RootWorkerParts): RootWorkers => new Workers(parts);
