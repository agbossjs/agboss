import { clusterDemandOf } from "../../application/cluster-demand.js";
import type { ClusterWakeDemand, DemandQuery } from "../../infrastructure/wake-demand.js";
import { TEST_START, VirtualClock } from "../clock.js";
import { instanceContextOf } from "./instance-context.js";
import { trackedStore } from "./tracked-store.js";
import type { WakeDemandContractTarget } from "./wake-demand-data.js";
import { fullStoresOf, type FullStores } from "./wake-demand-plant.js";

/** One empty store set of the wake demand contract (#786), and the demand it reads. */
export interface DemandWorld {
  readonly stores: FullStores;
  readonly clock: VirtualClock;
  /** The demand of the set's stores as `app.readClusterDemand()` reads it. */
  readonly demand: (query: DemandQuery) => Promise<ClusterWakeDemand>;
  readonly close: () => Promise<void>;
}

export async function demandWorldOf(target: WakeDemandContractTarget): Promise<DemandWorld> {
  const clock = new VirtualClock(new Date(TEST_START));
  await target.reset?.();
  const built = await target.world(instanceContextOf(clock, "instance-1"));
  const plain = fullStoresOf(target.name, built.stores);
  // a networked store's round trips end while the clock advances (#511)
  const stores = {
    leases: trackedStore(plain.leases, clock),
    records: trackedStore(plain.records, clock),
    pausedExecutions: trackedStore(plain.pausedExecutions, clock),
    childQueue: trackedStore(plain.childQueue, clock),
    rootQueue: trackedStore(plain.rootQueue, clock),
  };
  const { leases, ...others } = stores;
  return {
    stores,
    clock,
    demand: (query) => clusterDemandOf({ ...others, executionLeases: leases, clock }, query),
    close: async () => {
      await built.close?.();
    },
  };
}
