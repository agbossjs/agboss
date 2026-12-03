/**
 * #909, #1117: fencing stores whose cancel mark is lifted, the ways a port gets the permanent mark
 * wrong — and a lease store that loses it:
 *
 * - `prunedOnceRootRetired`: the retention lifts a mark older than its cutoff once the root's lease
 *   is retired (#1056's rule): a child lease of the tree still live writes after the cancel;
 * - `prunedByAge`: the retention lifts every mark older than its cutoff (#909's first port): a tree
 *   not over, or cancelled before its first acquire, writes after the cancel;
 * - `markDroppedByAcquire`: the lease store's `acquire` writes the row anew without its mark (an
 *   `INSERT OR REPLACE` of the lease columns only): the next holder writes after the cancel.
 */
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import type { ExecutionLease } from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryFencedEffectRepository } from "../../../src/infrastructure/in-memory-fenced-effect.repository.js";
import {
  treeKeyOf,
  type InMemoryDatabase,
} from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryOutboundCallRepository } from "../../../src/infrastructure/in-memory-outbound-call.repository.js";
import type { Milliseconds } from "../../../src/units/index.js";
import type {
  FencedEffectTarget,
  OutboundCallTarget,
} from "../../../src/testing/contracts/index.js";
import type { InstanceSeam, StoreFactory } from "../../infrastructure/contracts/store-kinds.js";
import { inMemoryFencedEffects } from "../../infrastructure/contracts/fenced-effect-stores.js";
import { inMemoryOutboundCalls } from "../../infrastructure/contracts/outbound-call-stores.js";

/** A tree's cancel mark with the root's lease state a broken retention reads beside it. */
interface MarkedTree {
  readonly cancelRequestedAt?: number;
  readonly isRetired?: boolean;
}

/** Which marks a broken retention lifts: of a tree, before the cutoff (ms). */
type Lifted = (row: MarkedTree, before: number) => boolean;

/** The fence rows' marks `isLifted` says, removed — what the broken sweep does after its own rows. */
function liftedMarks(database: InMemoryDatabase, before: number, isLifted: Lifted): void {
  for (const [key, fence] of database.treeFences) {
    const isRetired = database.executionLeases.get(key)?.isRetired;
    const row: MarkedTree = {
      ...(fence.cancelRequestedAt === undefined
        ? {}
        : { cancelRequestedAt: fence.cancelRequestedAt }),
      ...(isRetired === undefined ? {} : { isRetired }),
    };
    if (row.cancelRequestedAt === undefined || !isLifted(row, before)) continue;
    const { cancelRequestedAt: _lifted, ...kept } = fence;
    database.treeFences.set(key, kept);
  }
}

const leasesOf = (seam: InstanceSeam) =>
  new InMemoryExecutionLeaseRepository(seam.storeClock, seam.application, seam.database);

/** The core's in-memory fencing stores whose sweeps also lift the marks `isLifted` says. */
const liftingStores = (isLifted: Lifted) => ({
  effects: ((seam: InstanceSeam) => {
    const built = inMemoryFencedEffects(false)(seam);
    const leases = leasesOf(seam);
    const effects = new InMemoryFencedEffectRepository(seam.storeClock, seam.database, leases);
    const swept = effects.deleteExpired.bind(effects);
    effects.deleteExpired = async (cutoff) => {
      const removed = await swept(cutoff);
      liftedMarks(seam.database, cutoff.getTime(), isLifted);
      return removed;
    };
    return { ...built, effects, leases };
  }) satisfies StoreFactory<FencedEffectTarget>,
  calls: ((seam: InstanceSeam) => {
    const built = inMemoryOutboundCalls(seam);
    const leases = leasesOf(seam);
    const calls = new InMemoryOutboundCallRepository(seam.storeClock, seam.database, leases);
    const swept = calls.deleteExpired.bind(calls);
    calls.deleteExpired = async (cutoff) => {
      const removed = await swept(cutoff);
      liftedMarks(seam.database, cutoff.getTime(), isLifted);
      return removed;
    };
    return { ...built, calls, leases };
  }) satisfies StoreFactory<OutboundCallTarget>,
});

/** #1056's rule: a mark older than the cutoff, lifted once the root's own lease is retired. */
export const prunedOnceRootRetired = liftingStores(
  (row, before) => row.isRetired === true && (row.cancelRequestedAt ?? before) < before,
);

/** #909's first port: a mark older than the cutoff, lifted by age alone. */
export const prunedByAge = liftingStores(
  (row, before) => (row.cancelRequestedAt ?? before) < before,
);

/** A lease store whose `acquire` also drops the tree's cancel mark from its fence row. */
export class MarkDroppingLeases extends InMemoryExecutionLeaseRepository {
  readonly #rows: InMemoryDatabase;

  constructor(seam: InstanceSeam) {
    super(seam.storeClock, seam.application, seam.database);
    this.#rows = seam.database;
  }

  override async acquire(
    tenantId: string,
    rootExecutionId: string,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    const taken = await super.acquire(tenantId, rootExecutionId, duration);
    const key = treeKeyOf(tenantId, rootExecutionId);
    const fence = this.#rows.treeFences.get(key);
    if (taken !== undefined && fence !== undefined) {
      const { cancelRequestedAt: _dropped, ...kept } = fence;
      this.#rows.treeFences.set(key, kept);
    }
    return taken;
  }
}

/** The core's in-memory fencing stores over `MarkDroppingLeases`. */
export const markDroppedByAcquire = {
  leases: (seam: InstanceSeam): MarkDroppingLeases => new MarkDroppingLeases(seam),
  effects: ((seam: InstanceSeam) => {
    const built = inMemoryFencedEffects(false)(seam);
    const leases = new MarkDroppingLeases(seam);
    const effects = new InMemoryFencedEffectRepository(seam.storeClock, seam.database, leases);
    return { ...built, effects, leases };
  }) satisfies StoreFactory<FencedEffectTarget>,
  calls: ((seam: InstanceSeam) => {
    const built = inMemoryOutboundCalls(seam);
    const leases = new MarkDroppingLeases(seam);
    const calls = new InMemoryOutboundCallRepository(seam.storeClock, seam.database, leases);
    return { ...built, calls, leases };
  }) satisfies StoreFactory<OutboundCallTarget>,
};
