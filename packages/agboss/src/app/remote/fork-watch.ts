import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../infrastructure/child-execution-queue.repository.js";
import { waitOf, type Clock } from "../../infrastructure/clock.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import { minutes, seconds, type Milliseconds } from "../../units/index.js";
import type { ForkHandle } from "./fork-handle.js";

/** How long a process may take from its start to its claim, when `@Application({ isolatedWorker: { startTimeout } })` says nothing. */
const START_TIMEOUT: Milliseconds = minutes(1);
/** Between the two looks that must agree, and between SIGTERM and SIGKILL. */
const GRACE: Milliseconds = seconds(5);
/** How long a process whose child is over may leave a question without an answer: as long as a lease. */
const ANSWER_TIMEOUT: Milliseconds = seconds(30);

export interface ForkWatchParts {
  readonly queue: Pick<ChildExecutionQueueRepository, "findByTenantIdAndExecutionId">;
  readonly clock: Clock;
  readonly log: FrameworkLog;
  readonly startTimeout?: Milliseconds | undefined;
  /** `executionLimits.shutdownTimeout`: how long the process may close once its child's pass ended. */
  readonly shutdownTimeout: Milliseconds;
}

/** What the child's row says of a process that claimed it. */
enum Claim {
  /** The process's own, still. */
  Own = "own",
  /** Queued again or another worker's: that worker took the lease first, so this process's writes are refused. */
  Lost = "lost",
  /** The child ended, paused or is gone. */
  Over = "over",
}

const claimOf = (row: QueuedChildExecution | undefined, instanceId: string): Claim => {
  if (row?.status === ExecutionRecordStatus.Queued) return Claim.Lost;
  if (row?.status !== ExecutionRecordStatus.Running) return Claim.Over;
  return row.instanceId === instanceId ? Claim.Own : Claim.Lost;
};

/**
 * Ends the process of an isolated child that hangs: it lives, but does nothing, and while it lives its supervisor starts no other one for
 * the child. What it lost is read from the child's row, never guessed from a clock: a process that is slow and still renews its lease keeps
 * its claim, and is left alone. Every wait is on the monotonic clock, and two looks must agree: after the machine slept all leases look
 * expired, and a process that goes on then must get the time to renew, or to see that it lost its child and to close.
 */
export class ForkWatch {
  readonly #gone = new AbortController();
  /** Aborted once the process claimed its child, or found nothing to claim. */
  readonly #started = new AbortController();
  #instanceId: string | undefined;
  #isClosing = false;
  #isLooking = false;
  #answers = 0;

  constructor(
    private readonly parts: ForkWatchParts,
    readonly handle: ForkHandle,
    private readonly child: { readonly tenantId: string; readonly executionId: string },
  ) {
    void handle.exited.then(() => {
      this.#gone.abort();
    });
    void this.#start();
  }

  /** The process claimed its child as `instanceId`. */
  claimed(instanceId: string): void {
    this.#instanceId = instanceId;
    this.#started.abort();
  }

  /** The process says that its child's pass is over: it closes now. */
  ended(): void {
    this.#started.abort();
    if (this.#isClosing) return;
    this.#isClosing = true;
    void this.#close();
  }

  /** The process answered. */
  answered(): void {
    this.#answers += 1;
  }

  /** Compares the process's claim with the child's row; a look that runs already is enough. */
  look(): void {
    const instanceId = this.#instanceId;
    if (instanceId === undefined || this.#isLooking) return;
    if (this.#isClosing || this.#gone.signal.aborted) return;
    this.#isLooking = true;
    void this.#compare(instanceId).finally(() => {
      this.#isLooking = false;
    });
  }

  async #start(): Promise<void> {
    const over = AbortSignal.any([this.#started.signal, this.#gone.signal]);
    await this.parts.clock.sleep(this.parts.startTimeout ?? START_TIMEOUT, over);
    // after the machine slept the process may need a moment more
    await this.parts.clock.sleep(GRACE, over);
    if (!over.aborted) await this.#end("it did not claim its child in the start timeout");
  }

  async #close(): Promise<void> {
    await this.#sleep(waitOf(this.parts.shutdownTimeout + GRACE));
    if (this.#gone.signal.aborted) return;
    this.#warn("its child's pass ended, but the process did not");
    this.handle.kill();
  }

  async #compare(instanceId: string): Promise<void> {
    const first = await this.#claim(instanceId);
    if (first === Claim.Own) return;
    const before = this.#answers;
    if (first === Claim.Over) this.handle.ask();
    await this.#sleep(first === Claim.Over ? ANSWER_TIMEOUT : GRACE);
    // over, and it answers: it still works on the child's end (its undo steps), under its lease
    if (first === Claim.Over && this.#answers > before) return;
    if ((await this.#claim(instanceId)) !== first || this.#isClosing) return;
    if (this.#gone.signal.aborted) return;
    await this.#end(
      first === Claim.Over
        ? "its child is over and it answers nothing"
        : "it lost its child's lease",
    );
  }

  /** A store that fails says nothing against the process. */
  async #claim(instanceId: string): Promise<Claim> {
    const { tenantId, executionId } = this.child;
    try {
      const row = await this.parts.queue.findByTenantIdAndExecutionId(tenantId, executionId);
      return claimOf(row, instanceId);
    } catch {
      return Claim.Own;
    }
  }

  async #end(reason: string): Promise<void> {
    this.#isClosing = true;
    this.#warn(reason);
    this.handle.terminateGroup();
    await this.#sleep(GRACE);
    if (!this.#gone.signal.aborted) this.handle.kill();
  }

  #sleep(delay: Milliseconds): Promise<void> {
    return this.parts.clock.sleep(delay, this.#gone.signal);
  }

  #warn(reason: string): void {
    const { executionId, tenantId } = this.child;
    this.parts.log.warn(
      "isolated-worker.ended-hung",
      `the process of child execution ${executionId} hangs and is ended: ${reason}`,
      { executionId, tenantId },
    );
  }
}
