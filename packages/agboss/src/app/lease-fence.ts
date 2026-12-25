import { ExecutionError } from "../core/error-families/run-errors.js";
import type { Clock } from "../infrastructure/clock.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../infrastructure/execution-lease.repository.js";
import { waitOf } from "../infrastructure/clock.js";
import { minutes, seconds, type Milliseconds } from "../units/index.js";
import { unlessErased } from "./lease-erased.js";
import { ExecutionLeaseLostError, leaseExpiredError } from "./lease-lost.js";

/**
 * The length of a tree's lease — fixed, not a setting (Q58). An erasure relies on it: it completes one such
 * lease after its last mark (`erase-holders.ts`), so with lengths that differ it would have to wait for the longest.
 */
export const EXECUTION_LEASE: Milliseconds = seconds(30);

/**
 * A quarter of the lease (#928): tries at 1/4, 2/4 and 3/4 of it fall inside the trust (the lease
 * less the safety margin, 29 s of 30), so any two of the three may fail and the third confirm.
 */
export const RENEW_EVERY: Milliseconds = waitOf(EXECUTION_LEASE / 4);

/**
 * The bound of a store call outside a lease scope (#928): half the lease, above the store packages'
 * 10 s command timeout and below the 30 s of the sweep and worker periods.
 */
export const STORE_CALL_BOUND: Milliseconds = waitOf(EXECUTION_LEASE / 2);

/** The bound of a lease renewal (#928): below `RENEW_EVERY`, so the next tick finds it settled. */
export const RENEW_BOUND: Milliseconds = seconds(5);

/** The bound of a retention delete and an A2A file body (#928): a backlog may take minutes; never a hand-over. */
export const LONG_CALL_BOUND: Milliseconds = minutes(5);

/**
 * What the holder takes off the time its store says a lease has left (#533): the drift of its
 * monotonic clock and of the store's over one lease — the bound ρ_holder + ρ_store ≤ 1 s / 30 s.
 */
export const LEASE_SAFETY_MARGIN: Milliseconds = seconds(1);

/**
 * When the holder sent a request to its store (#533): its monotonic time and its wall time, read
 * together right before the request — never when the answer came.
 */
export interface SentAt {
  readonly monotonic: number;
  readonly wall: number;
}

/** Now, on both of the holder's clocks: the `sentAt` of a request about to be sent. */
export const sentAtOf = (clock: Clock): SentAt => ({
  monotonic: clock.monotonicNow(),
  wall: clock.now().getTime(),
});

/** A finite number: `Number.isFinite` is false for every non-number (#619: no `typeof` test beside it). */
const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

/**
 * The time a store's answer says is left, as the holder trusts it (#533): a finite number of ms ≥ 0,
 * never more than the lease it asked for. Anything else — no `remaining` (a store on the contract
 * before #533), `NaN`, `Infinity`, a boolean — is 0: the holder fails closed.
 */
export const trustedRemaining = (
  remaining: unknown,
  asked: Milliseconds = EXECUTION_LEASE,
): Milliseconds => waitOf(isFiniteNumber(remaining) ? Math.min(remaining, asked) : 0);

/** How a fence begins: its first answer, the request's `sentAt`, and the margin (default 1 s). */
export interface FenceStart {
  readonly sentAt: SentAt;
  readonly remaining: unknown;
  readonly margin?: Milliseconds | undefined;
}

/** The two deadlines of a fence: on the monotonic clock and on the wall clock. */
interface Deadlines {
  readonly monotonic: number;
  readonly wall: number;
}

/** The deadlines of an answer `remaining` to a request sent at `sentAt`, less `margin`. */
const deadlinesOf = (sentAt: SentAt, remaining: unknown, margin: Milliseconds): Deadlines => {
  const trusted = trustedRemaining(remaining) - margin;
  return { monotonic: sentAt.monotonic + trusted, wall: sentAt.wall + trusted };
};

/**
 * How long the holder may trust its lease (#335 S1, #533): until `sentAt + remaining −
 * LEASE_SAFETY_MARGIN` of the last acquire or renewal its store confirmed — `sentAt` when the holder
 * sent that request, `remaining` the store's answer. Counted on both of its clocks from `sentAt`,
 * and over at the earlier: an offset of its wall clock moves neither; a step of its wall clock back
 * is bounded by the monotonic count, a step forward or a suspend of the host (which stops the
 * monotonic clock while the store's time runs on) by the wall count. The wall clock only ever ends
 * the fence earlier, never later. `trustedUntil` is that deadline on the wall clock, for reading.
 */
export class LeaseFence {
  #until: Deadlines;
  /** What it takes off each answer: `LEASE_SAFETY_MARGIN` (a test proves it bites with less). */
  private readonly margin: Milliseconds;

  constructor(
    private readonly clock: Clock,
    start: FenceStart,
    private readonly lost: AbortController,
    private readonly rootExecutionId: string,
  ) {
    this.margin = start.margin ?? LEASE_SAFETY_MARGIN;
    this.#until = deadlinesOf(start.sentAt, start.remaining, this.margin);
  }

  /** The time (wall-clock ms) up to which the lease is valid here, for reading. */
  get trustedUntil(): number {
    return this.clock.now().getTime() + this.left;
  }

  /** How long (ms) the lease is still valid here, the earlier of its two counts; ≤ 0 once over. */
  get left(): number {
    const monotonic = this.#until.monotonic - this.clock.monotonicNow();
    const wall = this.#until.wall - this.clock.now().getTime();
    return Math.min(monotonic, wall);
  }

  /** The lease was reclaimed after a remote child wait (#333 PR 4, #516), sent at `sentAt`. */
  reclaimed(sentAt: SentAt, remaining: unknown): void {
    this.lost.signal.throwIfAborted();
    this.#until = deadlinesOf(sentAt, remaining, this.margin);
  }

  /**
   * Aborts the holder: another instance took the lease (or this instance can no longer acquire it),
   * or an external system fenced one of its writes (`reason`, #471).
   */
  lose(
    reason: ExecutionLeaseLostError = new ExecutionLeaseLostError({
      rootExecutionId: this.rootExecutionId,
    }),
  ): never {
    // aborting an aborted controller is a no-op that keeps its first reason (#619: no test of it)
    this.lost.abort(reason);
    throw this.lost.signal.reason;
  }

  /** Aborts the holder: the lease ran out with no renewal the store confirmed. */
  expire(): void {
    // a no-op once aborted: the first reason stays
    this.lost.abort(leaseExpiredError(this.rootExecutionId));
  }

  /** Expires the lease once it ran out here (#533: the earlier of its two counts); throws once lost. */
  check(): void {
    // Stryker disable next-line CallExpression: an aborted fence still throws its reason at the check's last line, as `expire()` keeps the first reason
    this.lost.signal.throwIfAborted();
    if (!(this.left > 0)) this.expire();
    this.lost.signal.throwIfAborted();
  }

  /**
   * A renewal sent at `sentAt` answered: a `remaining` time moves each deadline on (never back),
   * `false` (over) aborts, `undefined` (the store did not answer) aborts only once the lease ran out
   * here — before that the caller's write goes on. Throws the holder's `ExecutionLeaseLostError` once
   * aborted.
   */
  settle(sentAt: SentAt, renewed: Milliseconds | false | undefined): void {
    this.lost.signal.throwIfAborted();
    if (renewed === false) this.lose();
    if (renewed !== undefined) {
      const next = deadlinesOf(sentAt, renewed, this.margin);
      this.#until = {
        monotonic: Math.max(this.#until.monotonic, next.monotonic),
        wall: Math.max(this.#until.wall, next.wall),
      };
    }
    this.check();
  }
}

/** What the background renewal knows between its ticks. */
class RenewalState {
  isRenewing = false;
  isLost = false;
}

/**
 * Renews every `RENEW_EVERY` (a quarter of the lease) until stopped or lost, on a fixed cadence from the lease's start
 * (#928): a renewal that hangs does not push the next one out. Each is bounded at `RENEW_BOUND`; one
 * still in flight at its next tick is not overlapped — that tick is skipped. A store error is
 * retried at the next tick (the expiry below stops the holder when none succeeds in time).
 */
export async function renewInBackground(
  clock: Clock,
  working: AbortSignal,
  renew: () => Promise<void>,
): Promise<void> {
  const state = new RenewalState();
  for (;;) {
    await clock.sleep(RENEW_EVERY, working);
    if (working.aborted || state.isLost) return;
    if (state.isRenewing) continue;
    state.isRenewing = true;
    void renew()
      .catch((error: unknown) => {
        // a fenced write stops the lease with the family's refusal (#1317c): lost the same
        state.isLost =
          error instanceof ExecutionLeaseLostError || error instanceof ExecutionError.Fenced;
      })
      .finally(() => {
        state.isRenewing = false;
      });
  }
}

/**
 * Sleeps until the lease runs out here (`trustedUntil`, moved on by every confirmed renewal) and
 * then expires it (#335): the holder stops at the lease's end even while its store does not answer.
 */
async function expireInBackground(
  clock: Clock,
  working: AbortSignal,
  fence: LeaseFence,
): Promise<void> {
  for (;;) {
    const { left } = fence;
    if (!(left > 0)) {
      fence.expire();
      return;
    }
    const sleepFor = Number.isFinite(left) ? waitOf(left) : RENEW_EVERY;
    await clock.sleep(sleepFor, working);
    if (working.aborted) return;
  }
}

/** The yielded lease `held` taken back in the store, for the next length of a lease; `undefined`: another's, or its tree is erased. */
export const reclaimOf = (
  repository: ExecutionLeaseRepository,
  held: ExecutionLease,
): Promise<ExecutionLease | undefined> =>
  unlessErased(repository, held, () => repository.reclaim(held, EXECUTION_LEASE));

/**
 * A renewal of `held` in the store, sent now (`sentAt`, the monotonic clock, #533): `renewed` the
 * time the store says the lease has left, `false` when it is over, `undefined` when the store did not
 * answer.
 */
export async function renewalOf(
  { clock, repository }: { readonly clock: Clock; readonly repository: ExecutionLeaseRepository },
  held: ExecutionLease,
): Promise<{ readonly sentAt: SentAt; readonly renewed: Milliseconds | false | undefined }> {
  const sentAt = sentAtOf(clock);
  const renewed = await unlessErased(repository, held, () =>
    repository.renew(held, EXECUTION_LEASE),
  ).then(
    (remaining) => remaining ?? false,
    (): undefined => undefined,
  );
  return { sentAt, renewed };
}

/** A held lease that can be left to run out in its store instead of being given back (#1850). */
export interface LeftToExpire {
  /** Stops holding without a release: whoever takes the lease next, once it ran out, is told that its holder was lost. */
  leaveToExpire(cause: unknown): void;
}

/** What a take does about a holder that was lost before it (#1850). */
export interface TakenAfterLoss {
  /**
   * Run as soon as the store gave a lease whose last holder let it run out, before anything else: a loss is told once. When
   * it rejects there is no lease: it runs out in the store again, and the next take is told of the loss as well. `isUnreadable`: too many
   * processes died while they read the tree (#1878), so it is not to be read here either.
   */
  readonly onLost?: ((isUnreadable: boolean) => Promise<void>) | undefined;
}

/** Where a held lease counts itself (#485, `agboss.instance.leases.held`): until `until` aborts. */
export interface HeldLeases {
  hold(until: AbortSignal): void;
  /** The same count for the queued roots a root worker holds back (#1609). */
  readonly roots?: Pick<HeldLeases, "hold">;
}

/** The two loops of a held lease, until `working` ends: its renewals, and its expiry when none is confirmed in time. */
export function keptInBackground(
  clock: Clock,
  working: AbortSignal,
  fence: LeaseFence,
  renew: () => Promise<void>,
): void {
  void renewInBackground(clock, working, renew);
  void expireInBackground(clock, working, fence);
}
