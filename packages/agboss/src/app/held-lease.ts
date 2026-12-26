import type { StoreWithoutVerdict } from "../infrastructure/store-call-timeout.js";
import type { ExecutionLease } from "../infrastructure/execution-lease.repository.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { HeldExecutionLease, RenewalCheck } from "./execution-leases.js";
import type { LeaseTake, LeaseTaking } from "./execution-leases.js";
import { FencedHolders, isHandedOver, type FencedRefusalError } from "./handed-over.js";
import { keptInBackground, LeaseFence, type sentAtOf } from "./lease-fence.js";
import { ExecutionLeaseLostError, heldWhileYieldsRun } from "./lease-lost.js";
import { Abandonment } from "./lease-abandon.js";
import { HolderWord } from "./holder-word.js";
import { renewLeaseInBackground, renewLeaseNow } from "./lease-renew-ops.js";
import { releaseHeldLease, retakeHeldLease } from "./lease-retake.js";
import { reclaimLeaseInStore, yieldLeaseInStore } from "./lease-yield-ops.js";
import { LeaseAttempts, LeaseTurns, LeaseYields } from "./lease-yields.js";
import { WaitingMark } from "./waiting-mark.js";
import type { HeldLeaseStart } from "./lease-reporting.js";
import { UndoingLease } from "./lease-undos.js";
import type { Milliseconds } from "../units/index.js";

/**
 * A tree's lease held by this instance (`execution-leases.ts`): renewed and watched in the
 * background, fenced locally (#335), read by its steps' `executionContext.fence` (#471: its token,
 * its checks, a fenced write stopping it), yielded while every caller waits for remote children and
 * no step of the tree runs (#333 PR 4, #471) — yielded in the store, not released (#516): the lease
 * stays this holder's and is renewed on, so no other instance takes the waiting tree over.
 */
export class HeldLease extends UndoingLease implements HeldExecutionLease {
  readonly signal: AbortSignal;
  readonly #checks: RenewalCheck[] = [() => this.#waiting.renewed()];
  readonly #lost = new AbortController();
  readonly #stopped = new AbortController();
  readonly #fence: LeaseFence;
  readonly #turns = new LeaseTurns();
  readonly #holder: FencedHolders;
  readonly #take: LeaseTake | undefined;
  readonly #abandonment = new Abandonment();
  readonly #waiting: WaitingMark;
  readonly #attempts: LeaseAttempts;
  readonly #yields = new LeaseYields(async (shouldYield) => {
    if (this.#stopped.signal.aborted || this.#lost.signal.aborted) return;
    const held = heldWhileYieldsRun(this.#current);
    const ctx = this.#ctx();
    await (shouldYield
      ? yieldLeaseInStore({ ...ctx, held, onLost: () => this.#fence.lose() })
      : reclaimLeaseInStore({ ...ctx, held, onLost: (error) => this.#fence.lose(error) }));
  });
  /** Whether a store that gave no answer, and not this process standing still, ends the lease (#1878). */
  readonly #word: HolderWord;
  /** Its word that it was left to run out by a stop, once it is written (#1850, #1878). */
  #leaving: Promise<void> | undefined;
  #current: ExecutionLease | undefined;
  #isYieldedNow = false;

  constructor(
    private readonly taking: LeaseTaking,
    private readonly tree: ExecutionTree,
    initial: ExecutionLease,
    { sentAt, take }: HeldLeaseStart,
  ) {
    super(taking, tree, initial);
    this.#attempts = new LeaseAttempts(taking.clock);
    this.#waiting = new WaitingMark(taking, initial, this.#lost.signal);
    this.#take = take;
    this.reports.held(initial);
    this.signal = this.#lost.signal;
    this.#current = initial;
    const start = { sentAt, remaining: initial.remaining, margin: taking.safetyMargin };
    this.#fence = new LeaseFence(taking.clock, start, this.#lost, tree.rootExecutionId);
    this.#holder = new FencedHolders(this.scopeKey, this.fenced.bind(this));
    this.#holder.hold(initial.token);
    // the abort event fires once (`forget` is the same either way)
    // Stryker disable next-line StringLiteral: its holder is forgotten at the release as well; a fenced write of a lost holder's token only aborts what is aborted already
    this.#lost.signal.addEventListener("abort", this.#holder.forget);
    const working = AbortSignal.any([this.#stopped.signal, this.#lost.signal]);
    const token = () => this.#current?.token;
    this.#word = new HolderWord({ taking, tree, take, lost: this.#lost.signal, working, token });
    taking.heldLeases?.hold(working);
    keptInBackground(taking.clock, working, this.#fence, () => this.renew());
  }

  get token(): number | undefined {
    return this.#isYieldedNow ? undefined : this.#current?.token;
  }
  /** Its token, also while it is yielded (#1897): in the store it is held all the time. */
  get storedToken(): number | undefined {
    return this.#current?.token;
  }
  get holderInstanceId(): string | undefined {
    return this.#isYieldedNow ? undefined : this.#current?.holderInstanceId;
  }
  get trustedUntil(): number {
    return this.#fence.trustedUntil;
  }
  get left(): number {
    return this.#fence.left;
  }
  get isYielded(): boolean {
    return this.#isYieldedNow && !this.#lost.signal.aborted;
  }
  afterEachRenewal(check: RenewalCheck): void {
    this.#checks.push(check);
  }
  assertHeld(): void {
    this.#fence.check();
  }
  /** An external system fenced a write of this lease's token (#471): the holder stops with it. */
  fenced(error: FencedRefusalError): void {
    this.#lost.abort(error);
  }

  #ctx() {
    return {
      lease: this,
      repository: this.taking.repository,
      taking: this.taking,
      tree: this.tree,
      clock: this.taking.clock,
      turns: this.#turns,
      fence: this.#fence,
      checks: this.#checks,
      waiting: this.#waiting,
      take: this.#take,
      word: this.#word,
      leaving: this.#leaving,
      attempts: this.#attempts,
      abandonment: this.#abandonment,
      lost: this.#lost,
      stopped: this.#stopped,
      isYieldedNow: this.#isYieldedNow,
      leaseExecutionId: this.leaseExecutionId,
      reportsSettled: () => this.reports.settled(),
      forgetHolder: this.#holder.forget,
      markYielded: () => {
        this.#isYieldedNow = true;
      },
      clearYielded: () => {
        this.#isYieldedNow = false;
      },
      current: () => this.#current,
      clearCurrent: () => {
        this.#current = undefined;
      },
      // Stryker disable next-line BlockStatement: equivalent: onApplied sets #current immediately after turns.run resolves and before any queued turn runs (LeaseTurns chains turn.catch)
      setCurrent: (next: ExecutionLease | undefined) => {
        this.#current = next;
      },
      onApplied: (next: ExecutionLease, sentAt: ReturnType<typeof sentAtOf>, notify = false) => {
        this.#applyNewLease(next, sentAt, notify);
      },
    };
  }

  async renewNow(): Promise<void> {
    this.#lost.signal.throwIfAborted();
    await renewLeaseNow({ ...this.#ctx(), held: this.#current, isYieldedNow: this.#isYieldedNow });
  }

  async renew(): Promise<void> {
    this.#lost.signal.throwIfAborted();
    await renewLeaseInBackground(this.#ctx());
  }

  enterStep(options?: { readonly isUndo?: boolean }): Promise<() => void> {
    // an `AfterStep` stop (#1341b): the step in flight finishes, no new one starts — an undo,
    // the clean-up of what ran, still takes the lease back (#484 s07)
    if (options?.isUndo === true) return this.#yields.enterStep();
    const stopped = this.stoppedAfterStep;
    if (stopped !== undefined) return Promise.reject(stopped);
    // checked once the lease is this holder's again (#1859): what it reads is read under it
    return this.checkedStep(this.#yields.enterStep());
  }

  async yieldWhile<T>(wait: () => Promise<T>): Promise<T> {
    let handedOver = false;
    try {
      await this.#yields.startWaiting();
      return await wait();
    } catch (error) {
      handedOver = isHandedOver(error);
      throw error;
    } finally {
      await this.#yields.stopWaiting(handedOver);
    }
  }

  protected heldNow = (): ExecutionLease | undefined => this.#current;
  protected lost = (): never => this.#fence.lose();

  keepWhile(attempt: Promise<unknown>, maxWait: Milliseconds): void {
    this.#attempts.keep(attempt, maxWait, () => this.#yields.enterStep());
  }

  abandon(cause: StoreWithoutVerdict): Promise<void> {
    return this.#abandonment.run(cause, async () => {
      const word = this.#word.forAbandoned(cause);
      const lost = new ExecutionLeaseLostError({ rootExecutionId: this.rootExecutionId, cause });
      this.#lost.abort(lost);
      await Promise.all([this.reports.settled(), word]);
    });
  }

  leaveToExpire(cause: unknown): void {
    this.#leaving = this.#word.forStopped();
    this.#lost.abort(new ExecutionLeaseLostError({ rootExecutionId: this.rootExecutionId, cause }));
  }

  async retakeAboveFence(): Promise<boolean> {
    return retakeHeldLease(this.#ctx());
  }

  #applyNewLease(
    next: ExecutionLease,
    sentAt: ReturnType<typeof sentAtOf>,
    notifyTaken: boolean,
  ): void {
    this.#current = next;
    this.#isYieldedNow = false;
    this.#holder.hold(next.token);
    this.#fence.reclaimed(sentAt, next.remaining);
    this.reports.held(next);
    this.#waiting.set(false, next.token);
    if (notifyTaken)
      this.#take?.onTaken?.({ token: next.token, previousToken: next.takenOverFrom?.token });
  }

  async release({ isRetired = false }: { readonly isRetired?: boolean } = {}): Promise<void> {
    await releaseHeldLease(this.#ctx(), isRetired);
  }
}
