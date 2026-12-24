import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clusterDemandOf } from "../../application/cluster-demand.js";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import type { ClusterWakeDemand, DemandQuery } from "../../infrastructure/wake-demand.js";
import { seconds } from "../../units/index.js";
import { TEST_START, VirtualClock } from "../clock.js";
import { instanceContextOf } from "./instance-context.js";
import { trackedStore } from "./tracked-store.js";
import {
  randomOf,
  randomTree,
  type TreePlan,
  type WakeDemandContractTarget,
} from "./wake-demand-data.js";
import { modelOfAll } from "./wake-demand-model.js";
import { fullStoresOf, plantTrees, type FullStores } from "./wake-demand-plant.js";
import { WAKE_CASES } from "./wake-demand.cases.js";

/**
 * The wake demand contract (#786): what a store set counts as work for a worker, against a model written from what the
 * workers do. Two properties decide whether a pool may rest at zero pods: nothing that needs a worker reads 0, and nothing
 * that rests reads above 0. The named cases say each rule once; the search draws trees no single operation makes and compares
 * every source's count, by build and by workflow too, and names the smallest set of trees that disagrees.
 */

/** Seeds of the search; each plants `TREES` trees over an empty store. A set may ask for more. */
const DEFAULT_SEEDS = 25;
const TREES = 24;

const QUERIES: readonly DemandQuery[] = [
  {},
  { buildId: "build-a" },
  { primaryBuildId: "build-a" },
  { workflows: ["order-workflow"] },
  { buildId: "build-b", workflows: ["refund-workflow", "order-workflow"] },
];

interface World {
  readonly stores: FullStores;
  readonly clock: VirtualClock;
  readonly close: () => Promise<void>;
}

async function worldOf(target: WakeDemandContractTarget): Promise<World> {
  const clock = new VirtualClock(new Date(TEST_START));
  await target.reset?.();
  const built = await target.world(instanceContextOf(clock, "instance-1"));
  const stores = fullStoresOf(target.name, built.stores);
  return {
    // a networked store's round trips end while the clock advances (#511)
    stores: {
      leases: trackedStore(stores.leases, clock),
      records: trackedStore(stores.records, clock),
      pausedExecutions: trackedStore(stores.pausedExecutions, clock),
      childQueue: trackedStore(stores.childQueue, clock),
      rootQueue: trackedStore(stores.rootQueue, clock),
    },
    clock,
    close: async () => {
      await built.close?.();
    },
  };
}

/** Reads the demand of a set's stores as `app.readClusterDemand()` does. */
function demandIn(world: World, query: DemandQuery): Promise<ClusterWakeDemand> {
  const { leases, ...stores } = world.stores;
  return clusterDemandOf({ ...stores, executionLeases: leases, clock: world.clock }, query);
}

/** Plants `trees` in an empty store and reads the demand under each query. */
async function readOf(
  target: WakeDemandContractTarget,
  trees: readonly TreePlan[],
  queries: readonly DemandQuery[],
): Promise<readonly ClusterWakeDemand[]> {
  const world = await worldOf(target);
  try {
    await plantTrees(world.stores, trees, world.clock);
    const demands: ClusterWakeDemand[] = [];
    for (const query of queries) demands.push(await demandIn(world, query));
    return demands;
  } finally {
    await world.close();
  }
}

/** The demand the model gives `trees`, in the shape the application reads. */
function expectedOf(trees: readonly TreePlan[], query: DemandQuery): ClusterWakeDemand {
  const model = modelOfAll(trees, query);
  const counts: readonly number[] = Object.values(model);
  const total = counts.reduce((sum, count) => sum + count, 0);
  return { ...model, dueSchedules: 0, unfinishedErasures: 0, totalWakeDemand: total };
}

const isAgreed = (demands: readonly ClusterWakeDemand[], trees: readonly TreePlan[]): boolean =>
  QUERIES.every(
    (query, index) =>
      JSON.stringify(sorted(demands[index])) === JSON.stringify(sorted(expectedOf(trees, query))),
  );

const sorted = (demand: ClusterWakeDemand | undefined): readonly (readonly [string, unknown])[] =>
  Object.entries(demand ?? {}).sort(([left], [right]) => (left < right ? -1 : 1));

/** Every tree of a disagreeing walk that disagrees alone: what a failure shows; the whole walk when none does. */
async function smallestOf(
  target: WakeDemandContractTarget,
  trees: readonly TreePlan[],
): Promise<readonly TreePlan[]> {
  for (const tree of trees)
    if (!isAgreed(await readOf(target, [tree], QUERIES), [tree])) return [tree];
  return trees;
}

function registerSearch(target: WakeDemandContractTarget, seeds: number): void {
  it(`search: ${String(seeds)} seeds of ${String(TREES)} random trees — every source counts what the model says, by build and by workflow`, async () => {
    for (let seed = 1; seed <= seeds; seed += 1) {
      const random = randomOf(seed);
      const trees = Array.from({ length: TREES }, (_, index) =>
        randomTree(`tree-${String(index)}`, random),
      );
      if (isAgreed(await readOf(target, trees, QUERIES), trees)) continue;
      const smallest = await smallestOf(target, trees);
      const demands = await readOf(target, smallest, QUERIES);
      expect(
        demands,
        `seed ${String(seed)}: the counts of ${JSON.stringify(smallest)} are not the model's`,
      ).toEqual(QUERIES.map((query) => expectedOf(smallest, query)));
    }
    expect(seeds).toBeGreaterThan(0);
  });
}

function registerErasures(target: WakeDemandContractTarget): void {
  let world: World;
  beforeEach(async () => {
    world = await worldOf(target);
  });
  afterEach(() => world.close());

  it("an erasure nobody runs counts, one under a live runner does not, one whose runner died counts again", async () => {
    const { leases } = world.stores;
    const erasures = async (query: DemandQuery = {}): Promise<number> =>
      (await demandIn(world, query)).unfinishedErasures;
    await leases.openErasure({
      jobId: "job-1",
      selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-1" },
      options: "{}",
    });
    expect(await erasures()).toBe(1);
    // an erasure is any worker's: no build's own pool is woken for it
    expect(await erasures({ buildId: "build-a" })).toBe(0);

    const job = await leases.claimErasure("job-1", seconds(30));
    expect(await erasures()).toBe(0);
    await world.clock.advance(seconds(30));
    expect(await erasures()).toBe(1);

    expect(job).toBeDefined();
    await leases.cancelErasure("job-1");
    expect(await erasures()).toBe(0);
  });
}

/** Runs the wake demand contract on the target's stores; `seeds` more or fewer walks of the search. */
export function wakeDemandContract(
  target: WakeDemandContractTarget,
  options: { readonly seeds?: number } = {},
): void {
  describe(`wake demand contract (${target.name})`, () => {
    for (const { name, tree, expected } of WAKE_CASES)
      it(name, async () => {
        const [demand] = await readOf(target, [tree], [{}]);
        const total = Object.values(expected).reduce<number>((sum, count) => sum + count, 0);
        expect(demand).toEqual({
          ...expectedOf([], {}),
          ...expected,
          totalWakeDemand: total,
        });
      });
    registerErasures(target);
    registerSearch(target, options.seeds ?? DEFAULT_SEEDS);
  });
}
