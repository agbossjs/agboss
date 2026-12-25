/**
 * #533 AC4 — the skew harness: a holder and a taker on one lease store, each instance on its own
 * clock (`SkewedClock` over the test's `VirtualClock`, the "real" time), the store deciding expiry
 * either by its own time (the store clock: the test's clock — what a database's clock is) or, as
 * before #533, by the caller's clock. The holder renews as the framework's holder does, then its
 * store stops answering it; the taker asks for the lease every step. The invariants are checked at
 * every step of the real time, and the run reports what broke.
 */
import { NO_LOSS } from "../../../src/testing/contracts/lease-taker.js";
import { TEST_TAKE } from "../../helpers/lease-take.js";
import { executionLeasesOf, type HeldExecutionLease } from "../../../src/app/execution-leases.js";
import { EXECUTION_LEASE, LEASE_SAFETY_MARGIN } from "../../../src/app/lease-fence.js";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import { Clock, StoreClock, StoreTimeSource } from "../../../src/infrastructure/clock.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../../src/infrastructure/execution-lease.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { ClockSkew, SkewedClock } from "../../../src/testing/clock-skew.js";
import type { ContractTarget } from "../../../src/testing/contracts/instance-context.js";
import { seconds, type Milliseconds } from "../../../src/units/index.js";

/** Whose clock the store decides expiry by. */
export enum ExpiryTime {
  /** The store's own (#533): one clock for every instance, the database's. */
  Store = "the store's clock",
  /** The calling instance's (the design before #533). */
  Caller = "the caller's clock",
}

/**
 * The holder's host, where things happen to its clocks once its store stops answering it: a suspend
 * (its monotonic clock stops for `by` while the store's time runs on — and, `isWallFrozen`, its wall
 * clock too, as a monotonic-only fence would see it), or a step of its wall clock.
 */
export class HostClock extends Clock {
  #wallStep = 0;
  #frozen = { from: Infinity, until: Infinity };

  constructor(
    private readonly base: Clock,
    private readonly isWallFrozen = false,
  ) {
    super();
  }

  /** The time lost to the suspend so far, by the base's monotonic `at`. */
  #lostAt(at: number): number {
    return Math.max(0, Math.min(at, this.#frozen.until) - this.#frozen.from);
  }

  now(): Date {
    const base = this.base.now().getTime();
    const lost = this.isWallFrozen ? this.#lostAt(this.base.monotonicNow()) : 0;
    return new Date(base + this.#wallStep - lost);
  }

  override monotonicNow(): number {
    const at = this.base.monotonicNow();
    return at - this.#lostAt(at);
  }

  sleep(delay: Milliseconds, signal?: AbortSignal): Promise<void> {
    return this.base.sleep(delay, signal);
  }

  /** The host sleeps for `by`, from now. */
  suspend(by: Milliseconds): void {
    const from = this.base.monotonicNow();
    this.#frozen = { from, until: from + by };
  }

  /** Its wall clock jumps by `by` (negative: back). */
  stepWall(by: number): void {
    this.#wallStep += by;
  }
}

/** One scenario: each instance's skew, whose clock the store reads, the holder's margin. */
export interface SkewScenario {
  readonly holder: ClockSkew;
  readonly taker: ClockSkew;
  readonly time: ExpiryTime;
  readonly margin?: Milliseconds;
  /** The holder's own host clock instead of a skew, and what happens to it as its store stops. */
  readonly host?: {
    readonly clock: (base: Clock) => HostClock;
    readonly event: (clock: HostClock) => void;
  };
  /** How long each answer of the holder's store takes to come back after the store decided. */
  readonly answerDelay?: Milliseconds;
}

/** What one run saw: every broken invariant, and when the taker took the lease. */
export interface SkewRun {
  /** "two live holders at 12.3 s", "a send after the holder's fence at …", "late take …". */
  readonly violations: readonly string[];
  /** The holder's sends, each at its real time (ms after the start). */
  readonly sends: readonly number[];
  /** When the taker took the lease (ms after the start); undefined: it never did. */
  readonly takenAt: number | undefined;
}

/** How long the holder is healthy: long enough for a 1 % drift to add up to 1.8 s. */
const HEALTHY = seconds(180);
/** How long the run goes on once the holder's store stopped answering it. */
const STALLED = seconds(45);
/** The step of the real time in each phase. */
const HEALTHY_STEP = seconds(0.5);
const STALLED_STEP = seconds(0.1);
const TREE = { tenantId: "default", rootExecutionId: "root-1" };

const contextOf = (instanceId: string, clock: Clock) =>
  applicationContextOf({
    ...{ name: "skew-application", version: "1.0.0", instanceId, startedAt: clock.now() },
    ...{ profiles: ["test"] },
  });

/** The holder's store: its renewals, once `isDown`, fail as an unreachable store's do. */
function reachable(
  store: ExecutionLeaseRepository,
  state: { isDown: boolean; renewedAt: number[] },
  base: VirtualClock,
  delay: Milliseconds,
) {
  return Object.assign(Object.create(store) as ExecutionLeaseRepository, {
    renew: async (lease: ExecutionLease, length: Milliseconds) => {
      if (state.isDown) throw new Error("the lease store does not answer");
      const renewed = await store.renew(lease, length);
      if (renewed !== undefined) state.renewedAt.push(base.now().getTime());
      // the store decided; its answer is on its way back for `delay`
      if (delay > 0) await base.sleep(delay);
      return renewed;
    },
  });
}

/** Whether the holder trusts its lease now (its fence, on its own clock); never throws. */
const isLive = (held: HeldExecutionLease): boolean => {
  try {
    held.assertHeld();
    return true;
  } catch {
    return false;
  }
};

/** The holder's and the taker's stores and clocks of `scenario`, over the real time `base`. */
async function instancesOf(
  target: ContractTarget<ExecutionLeaseRepository>,
  scenario: SkewScenario,
  base: VirtualClock,
) {
  await target.reset?.();
  const host = scenario.host?.clock(base);
  const holderClock = host ?? new SkewedClock(base, scenario.holder);
  const storeTime = (own: Clock) =>
    scenario.time === ExpiryTime.Store
      ? new StoreClock(StoreTimeSource.Test, base)
      : new StoreClock(StoreTimeSource.Host, own);
  const build = (instanceId: string, clock: Clock) =>
    target.instance({
      clock,
      storeClock: storeTime(clock),
      instanceId,
      application: contextOf(instanceId, clock),
    });
  const state = { isDown: false, renewedAt: [base.now().getTime()] };
  const delay = scenario.answerDelay ?? (0 as Milliseconds);
  const holderStore = reachable(await build("instance-1", holderClock), state, base, delay);
  const taker = await build("instance-2", new SkewedClock(base, scenario.taker));
  const safetyMargin = scenario.margin ?? LEASE_SAFETY_MARGIN;
  const held = await executionLeasesOf(holderStore, holderClock, { ...NO_LOSS, safetyMargin }).hold(
    TREE,
    undefined,
    TEST_TAKE,
  );
  const stall = (): void => {
    state.isDown = true;
    if (host !== undefined) scenario.host?.event(host);
  };
  return { held, taker, state, stall };
}

/** Runs `scenario` on `target`'s store; the instances' clocks skewed over one real time. */
export async function runSkew(
  target: ContractTarget<ExecutionLeaseRepository>,
  scenario: SkewScenario,
): Promise<SkewRun> {
  const base = new VirtualClock();
  const start = base.now().getTime();
  const at = (): number => base.now().getTime() - start;
  const { held, taker, state, stall } = await instancesOf(target, scenario, base);
  const run = {
    violations: [] as string[],
    sends: [] as number[],
    takenAt: undefined as number | undefined,
  };
  const step = async (by: Milliseconds): Promise<void> => {
    await base.advance(by);
    const holderLive = isLive(held);
    if (holderLive) run.sends.push(at());
    if (
      run.takenAt === undefined &&
      (await taker.acquire(TREE.tenantId, TREE.rootExecutionId, EXECUTION_LEASE)) !== undefined
    )
      run.takenAt = at();
    if (run.takenAt !== undefined && holderLive)
      run.violations.push(`two live holders at ${String(at() / 1000)} s`);
  };
  for (let time = 0; time < HEALTHY; time += HEALTHY_STEP) await step(HEALTHY_STEP);
  stall();
  for (let time = 0; time < STALLED; time += STALLED_STEP) await step(STALLED_STEP);
  const lastRenewal = Math.max(...state.renewedAt.map((value) => value - start));
  const due = lastRenewal + EXECUTION_LEASE + LEASE_SAFETY_MARGIN;
  if (run.takenAt === undefined || run.takenAt > due)
    run.violations.push(
      `late take: at ${String((run.takenAt ?? Infinity) / 1000)} s, due by ${String(due / 1000)} s`,
    );
  await held.release().catch(() => undefined);
  return run;
}
