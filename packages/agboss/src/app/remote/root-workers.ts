import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import { claimCodecsOf, type RootClaimEligibility } from "../../infrastructure/root-claim.js";
import type { PayloadCodec } from "../../storage/payload-codec.js";
import type { QueuedRootExecution } from "../../infrastructure/root-execution-queue.repository.js";
import { SWEEP_EVERY } from "../../infrastructure/recovery.js";
import { seconds } from "../../units/index.js";
import type { QueuedRootEnd, RunQueuedRoot } from "../run-queued-root.js";
import { claimRoomOf, type StepCapacity } from "../step-slots.js";
import { ChildQueueWatch } from "./child-queue-watch.js";
import { LookPacing } from "./look-pacing.js";
import { RootHoldBack, type HoldBackParts } from "./root-hold-back.js";
import { QueuedLeftovers, type LeftoverParts } from "./root-leftovers.js";
import { BlockedRoots, NONE_SKIPPED, skipsLogged } from "./root-skips.js";
import { requeuedStuckRoots, type StuckRootParts } from "./root-stuck.js";

/**
 * The root claims of one application instance (#1614, ADR-0045): it claims queued roots (`depth = 1`) while it has a free step
 * slot (#332), and only while no child (`depth >= 2`) waits in the child queue — the children of the trees already running
 * come first, so a parent waiting on an `AnyWorker` child never deadlocks behind a queued root. It looks at once when a root
 * is queued in this process or the store's watch wakes it, and at every sweep (`SWEEP_EVERY`), which claims whatever a lost
 * wake-up left queued and puts back a `Running` row whose worker died before it began the root. A claimed root runs under
 * its tree's 30 s lease (`run-queued-root.ts`); a crash leaves the row `Running` and the tree's record where the recovery
 * sweep continues it.
 */

/** How soon the claim looks again after it yielded to a queued child. */
const YIELD_RECHECK = seconds(1);

/** With the queue, the records a look at a stuck `Running` row reads, the clock and the log. */
export interface RootWorkerParts extends StuckRootParts, Pick<HoldBackParts, "heldRoots"> {
  readonly records: StuckRootParts["records"] & LeftoverParts["records"];
  /** Where the children wait: a root is claimed only while none does. */
  readonly childQueue: Pick<ChildExecutionQueueRepository, "countByStatus">;
  readonly capacity?: StepCapacity | undefined;
  readonly interruption: AbortSignal;
  /** The runner of each workflow of the instance, by its name. */
  readonly runners: ReadonlyMap<string, RunQueuedRoot>;
  /**
   * What this instance's build may claim (#1465 R11, ADR-0043), read at each claim: the allowlist of `(snapshotHash,
   * "${workflow}:${start}")` and its rank, which the store's atomic claim keeps to. Absent: no filter.
   */
  readonly eligibility?: (() => Promise<RootClaimEligibility>) | undefined;
  /**
   * What this instance reads of a queued payload (#1689): the claim skips a row whose compression codec it has no decoder for,
   * and the later rows of that row's thread, until the codec's `unknownWait` has passed; every look logs what it skipped.
   */
  readonly codec?: PayloadCodec | undefined;
  // TODO(#1616): the tenant-fair claim (`fairness`) — until then the longest-waiting eligible root goes first
}

export interface RootWorkers {
  stop(): Promise<void>;
}

class Workers implements RootWorkers {
  readonly #stopped = new AbortController();
  /** The claimed roots at work here, by tree key: each one's row and its run. */
  readonly #running = new Map<string, QueuedRootExecution & { readonly done: Promise<void> }>();
  readonly #watch: ChildQueueWatch;
  readonly #pacing: LookPacing;
  readonly #heldBack: RootHoldBack;
  readonly #warned = new Set<string>();
  readonly #blocked: BlockedRoots;
  readonly #loop: Promise<void>;
  #looking: Promise<void> | undefined;
  #asked = 0;
  #isRechecking = false;

  constructor(private readonly parts: RootWorkerParts) {
    this.#blocked = new BlockedRoots(parts);
    this.#pacing = new LookPacing(parts.clock, this.#stopped.signal);
    this.#heldBack = new RootHoldBack(parts, this.#stopped.signal, () => void this.#look());
    this.#watch = new ChildQueueWatch(parts.queue, () => void this.#look(), parts.log, "root");
    this.#loop = this.#sweep();
  }

  async stop(): Promise<void> {
    this.#stopped.abort();
    await this.#loop;
    await this.#watch.close();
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
    this.#looking ??= this.#drainLooks().finally(() => {
      this.#looking = undefined;
    });
    return this.#looking;
  }

  async #drainLooks(): Promise<void> {
    while (this.#asked > 0 && !this.#stopped.signal.aborted) {
      this.#asked = 0;
      await this.#claimAll();
    }
  }

  async #claimAll(): Promise<void> {
    // within the backoff of a refused row the loop claims no more: it would take back the row just put in the queue
    while (!this.#stopped.signal.aborted && this.#room() > 0) {
      if (this.#pacing.isHeldOff || this.#heldBack.isFull) return;
      if (await this.#childrenWait()) {
        this.#recheckSoon();
        return;
      }
      const claimed = await this.#claim();
      if (claimed === undefined) return;
      this.#start(claimed);
    }
  }

  /** Whether a child waits in the queue: it is claimed before any root. A store that cannot be read counts as none. */
  async #childrenWait(): Promise<boolean> {
    const children = await this.parts.childQueue.countByStatus().catch(() => undefined);
    return (children?.queued ?? 0) > 0;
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

  async #claim(): Promise<QueuedRootExecution | undefined> {
    try {
      const eligibility = await this.parts.eligibility?.();
      const codecs = claimCodecsOf(this.parts.codec, this.parts.clock);
      const claimed = await this.parts.queue.claimNextQueued(eligibility, codecs);
      if (claimed === undefined) {
        const skipped = codecs === undefined ? NONE_SKIPPED : await skipsLogged(this.parts, codecs);
        // with no filter of its build's the claim leaves no root to another build
        if (eligibility !== undefined) await this.#blocked.look(skipped);
      }
      return claimed;
    } catch (error) {
      const text = `the root queue could not be read: ${String(error)}`;
      this.parts.log.warn("root-queue.failed", text, {});
      return undefined;
    }
  }

  #start(row: QueuedRootExecution): void {
    const key = treeKeyOf(row.tenantId, row.executionId);
    const finish = (ran: boolean): void => {
      this.#running.delete(key);
      if (ran) void this.#look();
    };
    const done = this.#run(row, key).then(
      () => {
        finish(true);
      },
      (error: unknown) => {
        // the row stays `Running`: a look at the sweep puts it back when its record never left `queued`
        const text = `root ${row.executionId} could not be run: ${String(error)}`;
        this.#warn("root-queue.run-failed", row, text);
        finish(false);
      },
    );
    this.#running.set(key, { ...row, done });
  }

  async #run(row: QueuedRootExecution, key: string): Promise<void> {
    const runner = this.parts.runners.get(row.workflow);
    if (runner === undefined) {
      this.#refused(row, key, `${row.workflow} is not a workflow of this application`);
      await this.#requeue(row);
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
      case "locked":
        this.#pacing.refused(key);
        await this.#requeue(row);
        return;
      case "unstarted":
        this.#heldBack.hold(row);
        return;
      case "unreadable":
        this.#refused(
          row,
          key,
          `the payload of root ${executionId} cannot be opened by this instance`,
        );
        await this.#requeue(row);
        return;
    }
  }

  /** A root this instance leaves to another: warned once, the next look paced. */
  #refused(row: QueuedRootExecution, key: string, text: string): void {
    this.#pacing.refused(key);
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    this.#warn("root-queue.refused", row, text);
  }

  #warn(code: string, { executionId, tenantId }: QueuedRootExecution, text: string): void {
    this.parts.log.warn(code, text, { executionId, tenantId });
  }

  /** Puts a claimed root back in the queue, only while it is still this claim. */
  async #requeue(row: QueuedRootExecution): Promise<void> {
    if (row.claimedAt === undefined) return;
    await this.parts.queue.requeueIfClaimed(row.tenantId, row.executionId, row.claimedAt);
  }
}

export const startRootWorkers = (parts: RootWorkerParts): RootWorkers => new Workers(parts);
