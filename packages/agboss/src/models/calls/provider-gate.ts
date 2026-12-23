import { currentShadowRun, type ShadowRun } from "../../experiments/shadow-run.js";
import type { Clock } from "../../infrastructure/clock.js";
import { waitOf } from "../../infrastructure/clock.js";
import type {
  RateLimitLease,
  RateLimitRepository,
} from "../../infrastructure/rate-limit.repository.js";
import { seconds, type Milliseconds } from "../../units/index.js";
import type { RateLimitPolicy } from "../policies/rate-limit-policy.js";
import { concurrencyAt, halvedAt, type ConcurrencyLevel } from "./concurrency-level.js";
import { heldPass, type GatePass, type PassRelease } from "./gate-pass.js";
import { waitInQueue, type GateTicket, type Waiter } from "./gate-waiter.js";
import { TenantFairQueue } from "./tenant-fair-queue.js";
import { sharedRoomFor, WINDOW, type CapKeys, type SharedCaps } from "./shared-room.js";
import { shadowPassOf } from "./shadow-shed.js";
import type { ModelMeters } from "../../metrics/call-meters.js";

/**
 * One provider's `rateLimitPolicy` in one application instance (#266): its waiting calls in the
 * tenant-fair queue, then — for the call the queue picks — the shared caps in `RateLimitRepository`:
 * the pause after a 429, the per-minute tokens and calls, a `maxConcurrentCalls` slot. Room held by
 * another instance is polled for on the clock; a release here lets the next call in at once.
 */

/** What a gate is made of. */
export interface ProviderGateOptions {
  readonly provider: string;
  readonly policy: RateLimitPolicy;
  readonly rateLimits: RateLimitRepository;
  readonly clock: Clock;
  /** The instance's model meters (#1612), read when a call is let in or a 429 comes; none: nothing is counted. */
  readonly meters?: () => ModelMeters | undefined;
}

/** How often room held elsewhere (another instance's slots, a full window) is asked for again. */
const POLL = seconds(0.25);

export class ProviderGate {
  readonly #queue: TenantFairQueue<Waiter>;
  readonly #inFlight = new Map<string, number>();
  #total = 0;
  #level: ConcurrencyLevel | undefined;
  /** When this instance's last slowdown pause ends (the clock's milliseconds). */
  #pauseEnd = 0;
  #pumping = false;
  #again = false;
  /** Whether the last look found no room for a call that waits. */
  #isFull = false;
  #wake: AbortController | undefined;
  readonly #keys: CapKeys;
  readonly #caps: SharedCaps;

  /** A tenant's slots per round under the policy's `TenantWeighted`; none for any other strategy. */
  get tenantWeight(): RateLimitPolicy["tenantWeight"] {
    return this.options.policy.tenantWeight;
  }

  constructor(private readonly options: ProviderGateOptions) {
    this.#queue = new TenantFairQueue(options.policy.balancing);
    const { provider } = options;
    this.#keys = {
      slots: `${provider}:slots`,
      calls: `${provider}:calls-per-minute`,
      tokens: `${provider}:tokens-per-minute`,
      cooldown: `${provider}:cooldown`,
    };
    this.#caps = { rateLimits: options.rateLimits, policy: options.policy, keys: this.#keys };
  }

  /** Waits for room; the ticket's signal ends the wait with its reason (`app.cancel`, a timeout). */
  async enter(ticket: GateTicket): Promise<GatePass> {
    const shadow = currentShadowRun();
    if (shadow !== undefined) return this.#enterShadow(ticket.tenantId, shadow);
    const { clock, provider, meters } = this.options;
    const enteredAt = clock.monotonicNow();
    const pass = await waitInQueue(this.#queue, ticket, () => {
      this.#pump();
    });
    // a call that was let in: how long it waited (one cancelled or failed in the queue was never admitted)
    meters?.()?.queueWait(provider, Math.max(0, clock.monotonicNow() - enteredAt) / 1000);
    return pass;
  }

  /** A call of a shadow run (#1665): let in at once while the provider has room to spare, else shed — it never waits. */
  #enterShadow(tenantId: string, run: ShadowRun): Promise<GatePass> {
    const { provider } = this.options;
    const taken = { isFull: this.#isFull, inFlight: this.#total, allowed: this.allowedNow() };
    const room = { ...this.#caps, ...taken };
    return shadowPassOf(run, provider, room, (lease) => this.#held(tenantId, lease));
  }

  /** The calls waiting in this instance's queue for room now (#1612). */
  waitingCount(): number {
    return this.#queue.size;
  }

  /**
   * A 429: the provider's whole queue pauses for `pause` on every instance (in the repository; a
   * later pause already set is kept), and this instance's effective `maxConcurrentCalls` halves,
   * growing back by one a minute (AIMD) — once per pause: a 429 of a call sent before the pause
   * only extends it.
   */
  async slowDown(pause: Milliseconds): Promise<void> {
    this.options.meters?.()?.throttled(this.options.provider);
    const now = this.options.clock.now().getTime();
    await this.options.rateLimits.pauseUntil(this.#keys.cooldown, new Date(now + pause));
    const max = this.options.policy.maxConcurrentCalls;
    if (max !== undefined && now >= this.#pauseEnd) this.#level = halvedAt(max, this.#level, now);
    this.#pauseEnd = Math.max(this.#pauseEnd, now + pause);
    this.#pump();
  }

  /** The calls this instance lets in at once now (`maxConcurrentCalls` lowered after a 429). */
  allowedNow(): number {
    const max = this.options.policy.maxConcurrentCalls;
    if (max === undefined) return Number.POSITIVE_INFINITY;
    return concurrencyAt(max, this.#level, this.options.clock.now().getTime());
  }

  readonly #inFlightOf = (tenantId: string): number => this.#inFlight.get(tenantId) ?? 0;

  #pump(): void {
    if (this.#pumping) {
      this.#again = true;
      return;
    }
    this.#pumping = true;
    void this.#drain();
  }

  async #drain(): Promise<void> {
    try {
      do {
        this.#again = false;
        await this.#grant();
      } while (this.#pumpedAgain());
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const waiter of this.#queue.takeAll()) waiter.fail(failure);
    } finally {
      this.#pumping = false;
    }
  }

  /** Whether a pump was asked for while this one ran (a release, a new waiter). */
  #pumpedAgain(): boolean {
    return this.#again;
  }

  /** Lets waiting calls in while there is room; else sleeps until a pause ends or polls again. */
  async #grant(): Promise<void> {
    for (;;) {
      const waiter = this.#queue.peek(this.#inFlightOf);
      this.#isFull = waiter !== undefined && this.#total >= this.allowedNow();
      if (waiter === undefined || this.#isFull) {
        this.#stopWaking();
        return; // nobody waits, or a release here pumps again
      }
      const pausedUntil = await this.options.rateLimits.pausedUntil(this.#keys.cooldown);
      if (pausedUntil !== undefined) {
        this.#isFull = true;
        this.#wakeAfter(pausedUntil.getTime() - this.options.clock.now().getTime());
        return;
      }
      const room = await sharedRoomFor(this.#caps, waiter);
      if (room.kind === "full") {
        this.#isFull = true;
        this.#wakeAfter(POLL);
        return;
      }
      if (waiter.isSettled()) {
        if (room.lease !== undefined) await this.options.rateLimits.release(room.lease);
        continue;
      }
      this.#admit(waiter, room.lease);
    }
  }

  #admit(waiter: Waiter, lease: RateLimitLease | undefined): void {
    this.#queue.take(waiter);
    waiter.admit(this.#held(waiter.tenantId, lease));
  }

  /** The pass of a call let in: counted in flight until it is released. */
  #held(tenantId: string, lease: RateLimitLease | undefined): GatePass {
    this.#total += 1;
    this.#inFlight.set(tenantId, this.#inFlightOf(tenantId) + 1);
    const { rateLimits, clock } = this.options;
    const onRelease = (release: PassRelease): Promise<void> => this.#released(release);
    return heldPass({ rateLimits, clock, onRelease }, lease, tenantId);
  }

  async #released({ tenantId, tokens }: PassRelease): Promise<void> {
    this.#total -= 1;
    const left = this.#inFlightOf(tenantId) - 1;
    if (left > 0) this.#inFlight.set(tenantId, left);
    else this.#inFlight.delete(tenantId);
    try {
      if (tokens > 0 && this.options.policy.perMinute.tokens !== undefined) {
        await this.options.rateLimits.addToWindow(this.#keys.tokens, tokens, WINDOW);
      }
    } finally {
      this.#pump();
    }
  }

  #wakeAfter(delay: number): void {
    this.#stopWaking();
    const timer = new AbortController();
    this.#wake = timer;
    void this.options.clock.sleep(waitOf(delay), timer.signal).then(() => {
      if (timer.signal.aborted) return;
      this.#wake = undefined;
      this.#pump();
    });
  }

  #stopWaking(): void {
    this.#wake?.abort();
    this.#wake = undefined;
  }
}
