import { expect } from "vitest";
import { eraseDataIn } from "../../app/erase-data.js";
import type { EraseSelection, StoreReport } from "../../app/erase-types.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { anyHoldsDataOf } from "../../infrastructure/tree-data-probe.js";
import { days, seconds } from "../../units/index.js";
import type { ErasureContractTarget, ErasureStores } from "./erasure-data.js";
import { plantAll } from "./erasure-plant.js";
import { inWorld, type Case } from "./erasure-world.js";
import { queuedRoot } from "./queued-root.js";
import { collect } from "./execution-lease-fence-gc.cases.js";

/**
 * The world of the tree data probe contract (#1689): the plan of the erasure contract with ended trees of no data of their own
 * beside it, its lease rows swept, its fence rows collected or not, and the rows an erasure then acts on.
 */

const STORE_NAMES = [
  "records",
  "pausedExecutions",
  "executionTrees",
  "checkpointer",
  "meshRequests",
  "a2aTasks",
  "a2aFiles",
  "a2aDirectMessages",
  "executionHistory",
  "childQueue",
  "rootQueue",
  "executionStreams",
  "fencedEffects",
  "outboundCalls",
] as const satisfies readonly (keyof ErasureStores)[];

/** The stores of the world an erasure reaches but the lease store, by name. */
export const probedOf = (stores: ErasureStores): Readonly<Record<string, object>> =>
  Object.fromEntries(
    STORE_NAMES.flatMap((name) => (stores[name] === undefined ? [] : [[name, stores[name]]])),
  );

export const LEASE = seconds(30);
export const OWNER = "o-1";
export const TENANT = "t-a";
export const SUBJECT_THREAD = `thread-${TENANT}-${OWNER}`;
export const LONELY_THREAD = "lonely-thread";

/** A tree of `OWNER` claimed with its keys, its lease taken and released: no data of its own. */
export async function emptyTree(
  leases: ExecutionLeaseRepository,
  root: string,
  threadId: string,
): Promise<void> {
  await leases.claimExecutionId({
    tenantId: TENANT,
    executionId: root,
    rootExecutionId: root,
    ownerId: OWNER,
    threadId,
  });
  const lease = await leases.acquire(TENANT, root, LEASE);
  if (lease === undefined) throw new Error(`${root} must be free`);
  await leases.release(lease);
}

/**
 * The plan, and ended trees of no data of their own beside it: two more trees in the subject's thread, one alone in a thread
 * of its own, and one alone in a thread whose only data is a queued root that names no owner — data an owner's erasure finds
 * only through that tree's fence row. A day later the lease rows of the ended trees are swept; when collected, then their fence
 * rows too. The trees whose fence row went.
 */
export async function plantedAndSwept(
  world: Case,
  isCollected: boolean,
): Promise<readonly string[]> {
  const { stores } = world.world;
  await plantAll(stores, world.ledger);
  await emptyTree(stores.leases, "extra-1", SUBJECT_THREAD);
  await emptyTree(stores.leases, "extra-2", SUBJECT_THREAD);
  await emptyTree(stores.leases, "bare", "bare-thread");
  await emptyTree(stores.leases, "lonely", LONELY_THREAD);
  await stores.rootQueue?.enqueue(
    queuedRoot("lonely-queued", { tenantId: TENANT, threadId: LONELY_THREAD }),
  );
  await world.clock.advance(days(1));
  const ended = new Set(["extra-1", "extra-2", "bare", "lonely"]);
  await stores.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 100, (tree) =>
    Promise.resolve(ended.has(tree.rootExecutionId)),
  );
  if (!isCollected) return [];
  const probed = probedOf(stores);
  const gone = await collect(stores.leases, world.clock.now(), 100, (tree) =>
    anyHoldsDataOf(probed, tree),
  );
  return gone.map(({ rootExecutionId }) => rootExecutionId).sort();
}

/** What an erasure acted on in every store, the fence rows aside: one line per store, collection and count. */
export const actedOn = (stores: Readonly<Record<string, StoreReport>>): string[] =>
  Object.entries(stores)
    .flatMap(([name, report]) =>
      (["erased", "tombstoned", "cleared"] as const).flatMap((kind) =>
        Object.entries(report[kind])
          .filter(([collection]) => collection !== "agboss_tree_fences")
          .map(([collection, count]) => `${name} ${kind} ${collection}: ${String(count)}`),
      ),
    )
    .sort();

/** The erasure of `selection` on a world planted and swept, with or without the GC of fence rows. */
export async function erasureWith(
  target: ErasureContractTarget,
  selection: EraseSelection,
  isCollected: boolean,
): Promise<{
  readonly acted: string[];
  readonly gone: readonly string[];
  readonly hasQueue: boolean;
}> {
  let result = { acted: [] as string[], gone: [] as readonly string[], hasQueue: false };
  await inWorld(target, async (world) => {
    const gone = await plantedAndSwept(world, isCollected);
    const report = await eraseDataIn(world.surface(), selection);
    expect(report.status).toBe("completed");
    result = {
      acted: actedOn(report.stores),
      gone,
      hasQueue: world.world.stores.rootQueue !== undefined,
    };
  });
  return result;
}
