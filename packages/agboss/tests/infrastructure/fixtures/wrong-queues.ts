import type { ApplicationContext } from "../../../src/flow/context/application-context.js";
import type { StoreClock } from "../../../src/infrastructure/clock.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import {
  treeKeyOf,
  type InMemoryDatabase,
} from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { claimableIn } from "../../../src/infrastructure/in-memory-root-queue-ops.js";
import { activeRowsIn, waitingShares } from "../../../src/infrastructure/in-memory-tenant-queue.js";
import { levelKeyOf } from "../../../src/infrastructure/in-memory-queue-levels.js";
import type {
  RefusedRoot,
  RootClaimCodecs,
  RootClaimEligibility,
} from "../../../src/infrastructure/root-claim.js";
import type { QueuedRootExecution } from "../../../src/infrastructure/root-execution-queue.repository.js";
import { claimedRoot, rootClaimOrder } from "../../../src/infrastructure/root-queue-results.js";
import {
  ROOT_LEVEL,
  advancedTime,
  chargeOf,
  chargedState,
  fairlyFirst,
  isLiveRow,
  keepsVirtualTime,
  virtualStartOf,
  type FairView,
  type QueueClaimFairness,
  type TenantQueueState,
} from "../../../src/infrastructure/tenant-fairness.js";

/**
 * Root queues that are wrong the way a store's first try is (#1616, review B2): each claims "fairly" and passed the first contracts.
 * `wrong-queues.test.ts` proves which published cases refuse each of them. Fixtures of that test alone.
 */

/** What a wrong claim reads before it writes. */
interface Snapshot {
  readonly active: ReadonlyMap<string, number>;
  readonly systemTime: number;
  readonly states: ReadonlyMap<string, TenantQueueState>;
}

const ROOTS = levelKeyOf(ROOT_LEVEL);

/** The rows a claim in flight holds locked, per backing store. */
const lockedRows = new WeakMap<InMemoryDatabase, Set<string>>();

/** An in-memory root queue whose claim reads and writes in steps of its own. */
abstract class SteppedRoots extends InMemoryRootExecutionQueueRepository {
  constructor(
    protected readonly time: Pick<StoreClock, "now">,
    protected readonly me: ApplicationContext,
    protected readonly rows: InMemoryDatabase,
  ) {
    super(time, me, rows);
  }

  protected snapshot(fairness: QueueClaimFairness): Snapshot {
    const level = this.rows.queueLevels.get(ROOTS);
    return {
      active: activeRowsIn(this.rows, this.time.now(), fairness),
      systemTime: level?.systemTime ?? 0,
      states: new Map(level?.tenants),
    };
  }

  /** What a claim waits for between its read and its write: nothing (one atomic step) in a queue that is wrong in its read alone. */
  protected between(): Promise<void> | undefined {
    return undefined;
  }

  protected charge(fairness: QueueClaimFairness, row: QueuedRootExecution): number {
    return chargeOf(fairness.strategy, row.tenantWeight);
  }

  /** The system's virtual time after a claim. */
  protected advanced(systemTime: number, start: number, { strategy }: QueueClaimFairness): number {
    return advancedTime(systemTime, start, waitingShares(this.rows.rootQueue.values(), strategy));
  }

  /** Whether the row is part of the tenants' share: live work (#1665). */
  protected isShared(row: QueuedRootExecution): boolean {
    return isLiveRow(row);
  }

  #mirrored(row: QueuedRootExecution | undefined): QueuedRootExecution | undefined {
    if (row === undefined) return undefined;
    const claimed = claimedRoot(row, this.me.instanceId, this.time.now());
    this.rows.rootQueue.set(treeKeyOf(row.tenantId, row.executionId), claimed);
    return claimed;
  }

  override async claimNextQueued(
    eligibility?: RootClaimEligibility,
    codecs?: RootClaimCodecs,
    fairness?: QueueClaimFairness,
    refused?: readonly RefusedRoot[],
  ): Promise<QueuedRootExecution | undefined> {
    if (fairness === undefined)
      return super.claimNextQueued(eligibility, codecs, undefined, refused);
    const locked = lockedRows.get(this.rows) ?? new Set<string>();
    lockedRows.set(this.rows, locked);
    const { active, systemTime, states } = this.snapshot(fairness);
    const view: FairView = {
      fairness,
      startOf: (tenantId) => virtualStartOf(states.get(tenantId), systemTime),
      activeOf: (tenantId) => active.get(tenantId) ?? 0,
    };
    const queued = claimableIn(this.rows, eligibility, codecs, refused)
      .sort(rootClaimOrder)
      .filter((root) => !locked.has(root.executionId));
    const shared = queued.filter((root) => this.isShared(root));
    const first = fairlyFirst(shared, (root) => Number(isLiveRow(root)), view);
    if (first === undefined) return this.#mirrored(queued.find((root) => !this.isShared(root)));
    locked.add(first.executionId);
    const gap = this.between();
    if (gap !== undefined) await gap;
    const now = this.time.now();
    const charge = this.charge(fairness, first);
    if (keepsVirtualTime(fairness)) {
      const start = virtualStartOf(states.get(first.tenantId), systemTime);
      const tenants =
        this.rows.queueLevels.get(ROOTS)?.tenants ?? new Map<string, TenantQueueState>();
      tenants.set(
        first.tenantId,
        chargedState(states.get(first.tenantId), systemTime, charge, now),
      );
      this.rows.queueLevels.set(ROOTS, {
        systemTime: this.advanced(systemTime, start, fairness),
        updatedAt: now,
        tenants,
      });
    }
    const claimed = { ...claimedRoot(first, this.me.instanceId, now), fairCharge: charge };
    this.rows.rootQueue.set(treeKeyOf(first.tenantId, first.executionId), claimed);
    locked.delete(first.executionId);
    return claimed;
  }
}

/**
 * `READ COMMITTED` with `FOR UPDATE SKIP LOCKED` and nothing more: the row itself is locked, the counts and the virtual time come from
 * a snapshot, and the charge is an absolute write of it — so claims at once pass the cap and lose each other's charges.
 */
export class RacyRoots extends SteppedRoots {
  protected override between(): Promise<void> {
    return new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** Counts the running rows of its own queue: a tenant's children, its leases and its held trees say nothing to it. */
export class OwnCountRoots extends SteppedRoots {
  protected override snapshot(fairness: QueueClaimFairness): Snapshot {
    const active = new Map<string, number>();
    for (const root of this.rows.rootQueue.values())
      if (
        root.status === ExecutionRecordStatus.Running &&
        root.isWaiting !== true &&
        isLiveRow(root)
      )
        active.set(root.tenantId, (active.get(root.tenantId) ?? 0) + 1);
    return { ...super.snapshot(fairness), active };
  }
}

/** The first formula of #1616: a start is never before the wall clock, and a claim costs one of its seconds. */
export class WallClockRoots extends SteppedRoots {
  protected override snapshot(fairness: QueueClaimFairness): Snapshot {
    return { ...super.snapshot(fairness), systemTime: this.time.now().getTime() };
  }

  protected override charge(fairness: QueueClaimFairness, row: QueuedRootExecution): number {
    return super.charge(fairness, row) / 1000;
  }
}

/** The second formula of #1616: the system's virtual time is the start of the last claim, so newcomers alone hold it still. */
export class StandingTimeRoots extends SteppedRoots {
  protected override advanced(_systemTime: number, start: number): number {
    return start;
  }
}

/** Claims the live roots first and then the shadows (#1665) by the same share: mirrored work takes its tenants' turns and their places. */
export class SharedShadowRoots extends SteppedRoots {
  protected override isShared(): boolean {
    return true;
  }

  protected override advanced(
    systemTime: number,
    start: number,
    { strategy }: QueueClaimFairness,
  ): number {
    const rows = [...this.rows.rootQueue.values()];
    const asLive = rows.map((root) => ({ ...root, isShadowDryRun: undefined }));
    return advancedTime(systemTime, start, waitingShares(asLive, strategy));
  }
}

/** The running counters of `LeakyRoots`, per backing store. */
const counters = new WeakMap<InMemoryDatabase, Map<string, number>>();

/** A running counter per tenant that only the claim and the worker's own end keep, as a Redis set would: every other way out leaks a place. */
export class LeakyRoots extends InMemoryRootExecutionQueueRepository {
  readonly #running: Map<string, number>;

  constructor(
    clock: Pick<StoreClock, "now">,
    application: ApplicationContext,
    database: InMemoryDatabase,
  ) {
    super(clock, application, database);
    this.#running = counters.get(database) ?? new Map<string, number>();
    counters.set(database, this.#running);
  }

  override async claimNextQueued(
    eligibility?: RootClaimEligibility,
    codecs?: RootClaimCodecs,
    fairness?: QueueClaimFairness,
    refused?: readonly RefusedRoot[],
  ): Promise<QueuedRootExecution | undefined> {
    const cap = fairness?.maxConcurrentPerTenant ?? Infinity;
    const full = [...this.#running].filter(([, count]) => count >= cap).map(([tenant]) => tenant);
    const claimed = await super.claimNextQueued(
      eligibility,
      codecs,
      fairness === undefined
        ? undefined
        : {
            strategy: fairness.strategy,
            excludeTenantIds: [...(fairness.excludeTenantIds ?? []), ...full],
          },
      refused,
    );
    if (claimed !== undefined) this.#count(claimed.tenantId, 1);
    return claimed;
  }

  override async completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    const isEnded = await super.completeByTenantIdAndExecutionId(tenantId, executionId, status);
    if (isEnded) this.#count(tenantId, -1);
    return isEnded;
  }

  #count(tenantId: string, by: number): void {
    this.#running.set(tenantId, (this.#running.get(tenantId) ?? 0) + by);
  }
}
