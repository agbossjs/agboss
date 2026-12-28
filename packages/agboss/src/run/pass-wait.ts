/**
 * Shared post-graph wait per pass (#1852): stops new steps, waits for running visits/bodies while
 * the lease renews, stores late writes via {@link flushTargets}, then lets the caller decide.
 * Zero reads, timers, or renewals when idle. Ends on lease loss (stores nothing), shutdown timeout
 * (leaves lease to expire, #1850), step timeout, or crash; warns once after `compensationTimeout`.
 */
import type { UnknownEffect } from "../flow/runtime/compensation/unknown-effects.js";
import type { SharedCleanupBound } from "../flow/runtime/interrupt-wait.js";
import type { StepEntries, StepEntry } from "../flow/runtime/step-entries.js";
import { timeoutError, timeoutOn, type Clock } from "../infrastructure/clock.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { LateWriteTarget } from "../langchain-adapter/late-writes.js";
import type { Milliseconds } from "../units/index.js";
import { flushTargets, type AboveFenceResult } from "./late-write-flush.js";
import {
  captureLateWrite,
  PASS_WAIT_KEY,
  passWaitOf,
  settledAfterGraph,
  withPassWait,
} from "./pass-wait-config.js";
import {
  awaitPools,
  isInterruptedCleanup,
  matcherOf,
  PassClosedError,
  refusePendingWrites,
  signalOf,
  stopWaitOn,
  warnStillRunning,
  type LateWriteSource,
  type PassWaitLease,
} from "./pass-wait-helpers.js";

export {
  captureLateWrite,
  PASS_WAIT_KEY,
  PassClosedError,
  passWaitOf,
  settledAfterGraph,
  withPassWait,
  type AboveFenceResult,
  type LateWriteSource,
  type PassWaitLease,
};

export interface PassWaitOptions {
  readonly tree: ExecutionTree;
  readonly scopeKey: string | undefined;
  readonly executionId?: string | undefined;
  readonly parent?: PassWait | undefined;
  readonly stepEntries: StepEntries | undefined;
  readonly lease: PassWaitLease | undefined;
  readonly clock: Clock;
  readonly timeout: Milliseconds;
  readonly cleanupBound?: SharedCleanupBound | undefined;
  readonly interruption: AbortSignal | (() => AbortSignal | undefined);
  readonly log: FrameworkLog | undefined;
  readonly leaveOnInterruption?: boolean | undefined;
  readonly onUnstored?: ((effects: readonly UnknownEffect[]) => Promise<void>) | undefined;
  readonly retakeAboveFence?: (() => Promise<AboveFenceResult>) | undefined;
  readonly isPauseFenced?: (() => Promise<boolean>) | undefined;
}

export class PassWait {
  readonly #options: PassWaitOptions;
  readonly #pending: LateWriteTarget[] = [];
  #isClosing = false;
  #hasUnstored = false;
  #settling: Promise<void> | undefined;

  constructor(options: PassWaitOptions) {
    this.#options = options;
  }
  forChild(executionId: string): PassWait {
    // N1 (#1852): a local child never touches the root lease; under an Immediate pause fence it follows H1.
    return new PassWait({
      ...this.#options,
      executionId,
      parent: this,
      isPauseFenced: undefined,
      retakeAboveFence: undefined,
    });
  }
  /** M2 (#1852): a child inherits its parent's closing state so it cannot start new steps during parent settle. */
  get isClosing(): boolean {
    return this.#isClosing || this.#options.parent?.isClosing === true;
  }
  get hasUnstored(): boolean {
    return this.#hasUnstored;
  }
  get cleanupBound(): SharedCleanupBound | undefined {
    return this.#options.cleanupBound;
  }
  closedError(): PassClosedError {
    return new PassClosedError();
  }
  capture(target: LateWriteTarget): void {
    this.#pending.push(target);
  }

  #markUnstored(): void {
    this.#hasUnstored = true;
    if (this.#options.parent !== undefined) this.#options.parent.#markUnstored();
  }

  hasOpen(): boolean {
    const { stepEntries, tree } = this.#options;
    if (stepEntries === undefined) return false;
    const match = matcherOf(this.#options);
    return stepEntries.visits.hasWhere(tree, match) || stepEntries.hasWhere(tree, match);
  }

  settle(): Promise<void> {
    this.#isClosing = true;
    this.#settling ??= this.#runSettle();
    return this.#settling;
  }

  #openNow(): readonly StepEntry[] {
    const { stepEntries, tree } = this.#options;
    // Stryker disable next-line ArrayDeclaration: equivalent: callers guard #openNow() with hasOpen(), so stepEntries is defined
    if (stepEntries === undefined) return [];
    const match = matcherOf(this.#options);
    return [
      ...stepEntries.visits.openOf(tree).filter(match),
      ...stepEntries.openOf(tree).filter(match),
    ];
  }

  #refusePending(): void {
    if (this.#pending.length > 0) this.#markUnstored();
    refusePendingWrites(this.#options, this.#pending);
    this.#pending.length = 0;
  }

  async #waitForSteps(): Promise<void> {
    const { stepEntries, tree, lease, clock, timeout, cleanupBound } = this.#options;
    if (stepEntries === undefined || !this.hasOpen()) return;
    if (lease?.signal.aborted === true) {
      warnStillRunning(this.#options, this.#openNow(), "lost");
      return;
    }
    const match = matcherOf(this.#options);
    if (
      cleanupBound !== undefined &&
      stepEntries.cleanups.hasWhere(tree, isInterruptedCleanup(match))
    )
      cleanupBound.startedAt ??= clock.monotonicNow();
    const stop = stopWaitOn(lease?.signal, signalOf(this.#options.interruption));
    const warnTimer = timeoutOn(clock, timeout, timeoutError);
    const onWarn = () => {
      if (!stop.signal.aborted && this.hasOpen())
        // Stryker disable next-line StringLiteral: equivalent: warnStillRunning uses the waiting message for any kind other than lost or stopping
        warnStillRunning(this.#options, this.#openNow(), "waiting");
    };
    warnTimer.signal.addEventListener("abort", onWarn);
    try {
      await awaitPools(stepEntries, tree, match, stop.signal);
    } finally {
      warnTimer.signal.removeEventListener("abort", onWarn);
      warnTimer.release();
      stop.release();
    }
  }

  #stopIfInterrupted(): boolean {
    const interruption = signalOf(this.#options.interruption);
    if (interruption?.aborted !== true || !this.hasOpen()) return false;
    this.#markUnstored();
    warnStillRunning(this.#options, this.#openNow(), "stopping");
    this.#pending.length = 0;
    if (this.#options.leaveOnInterruption ?? true)
      this.#options.lease?.leaveToExpire(interruption.reason);
    // Stryker disable next-line BooleanLiteral: equivalent: #pending is cleared above, so falling through to #flushPending immediately returns
    return true;
  }

  async #flushPending(): Promise<void> {
    const targets = this.#pending.splice(0);
    await flushTargets(
      {
        tree: this.#options.tree,
        executionId: this.#options.executionId,
        leaseSignal: this.#options.lease?.signal,
        interruption: () => signalOf(this.#options.interruption),
        clock: this.#options.clock,
        log: this.#options.log,
        leaveToExpire: (cause) => {
          this.#options.lease?.leaveToExpire(cause);
        },
        markUnstored: () => {
          this.#markUnstored();
        },
        onUnstored: this.#options.onUnstored,
        retakeAboveFence: this.#options.retakeAboveFence,
        isPauseFenced: this.#options.isPauseFenced,
      },
      targets,
    );
  }

  async #runSettle(): Promise<void> {
    if (!this.hasOpen() && this.#pending.length === 0) return;
    await this.#waitForSteps();
    if (this.#options.lease?.signal.aborted === true) {
      this.#refusePending();
      return;
    }
    if (this.#stopIfInterrupted()) return;
    await this.#flushPending();
  }
}
