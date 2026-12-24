import { StoreError, StoreErrorKind } from "../core/error-families/store-errors.js";
import type { OwnBuild } from "../app/own-build.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { UnclaimableRoots } from "./unclaimable-roots.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { ClusterWakeDemand, DemandQuery } from "../infrastructure/wake-demand.js";

/** The stores the wake demand is read from (#786). */
export type DemandStores = Pick<
  Infrastructure,
  | "records"
  | "pausedExecutions"
  | "rootQueue"
  | "childQueue"
  | "executionLeases"
  | "clock"
  | "businessClock"
> & {
  /** How many schedules wait for a worker (#1615), filled by `withSchedules`. None: no schedule is asked for. */
  readonly dueSchedules?: ((now: Date) => Promise<number>) | undefined;
};

/** A store that cannot count is refused by the name of what it lacks: a count nobody made must never read as no work. */
const cannotCount = (method: string): StoreError =>
  StoreError.of(StoreErrorKind.DeploymentUnsupported, {
    message:
      `the wake demand needs ${method}, which the configured store does not implement: ` +
      "upgrade the store package, and keep minReplicaCount at 1 until then",
  });

/** `count` bound to its store, or the refusal. */
const requiredOf = <TArgs extends unknown[], TCount>(
  method: string,
  count: ((...args: TArgs) => Promise<TCount>) | undefined,
): ((...args: TArgs) => Promise<TCount>) => {
  if (count === undefined) throw cannotCount(method);
  return count;
};

/** Of `trees`, how many the cluster holds no live lease for: the database only mirrors their lease. */
async function deadInCluster(
  leases: DemandStores["executionLeases"],
  trees: readonly ExecutionTree[],
): Promise<number> {
  if (trees.length === 0) return 0;
  const live = await requiredOf(
    "ClusterLeaseCoordinator.filterLiveLeases",
    leases.filterLiveLeases?.bind(leases),
  )(trees);
  return trees.filter(
    ({ tenantId, rootExecutionId }) => !live.has(`${tenantId}\u0000${rootExecutionId}`),
  ).length;
}

/**
 * `stores` with the count of the schedules of `application` (#1615): every one that waits, whichever build declared it. The next
 * worker settles them all, those included that no build declares any more.
 */
export const withSchedules = <TStores extends DemandStores & Pick<Infrastructure, "schedules">>(
  stores: TStores,
  application: string | undefined,
): DemandStores =>
  application === undefined
    ? stores
    : { ...stores, dueSchedules: () => stores.schedules.countDue(application) };

/** An erasure and a schedule are any build's: the pool of one build is not woken for them. */
async function sharedDemandOf(
  { buildId }: DemandQuery,
  countSchedules: () => Promise<number> | undefined,
  countErasures: () => Promise<number>,
): Promise<Pick<ClusterWakeDemand, "dueSchedules" | "unfinishedErasures">> {
  if (buildId !== undefined) return { dueSchedules: 0, unfinishedErasures: 0 };
  return {
    dueSchedules: (await countSchedules()) ?? 0,
    unfinishedErasures: await countErasures(),
  };
}

/**
 * The wake demand of the application over its stores (#786): every source once, each by the store's own count. One that
 * fails rejects the whole read — an autoscaler that saw part of the work could scale to zero over the rest. The reads are
 * not one snapshot: a tree a caller moves between two of them (an answer recorded meanwhile) can be missed by this read; its
 * rows stay, so the next read counts it. An autoscaler reads again before it scales down.
 */
export async function clusterDemandOf(
  stores: DemandStores,
  query: DemandQuery = {},
): Promise<ClusterWakeDemand> {
  const { records, pausedExecutions, rootQueue, childQueue, executionLeases } = stores;
  const now = (stores.businessClock ?? stores.clock).now();
  const countRoots = requiredOf(
    "ExecutionRecordRepository.countUnleasedRunningRoots",
    records.countUnleasedRunningRoots?.bind(records),
  );
  const countPauses = requiredOf(
    "PausedExecutionRepository.countDueActions",
    pausedExecutions.countDueActions?.bind(pausedExecutions),
  );
  const countQueued = requiredOf(
    "RootExecutionQueueRepository.countDemand",
    rootQueue.countDemand?.bind(rootQueue),
  );
  const countChildren = requiredOf(
    "ChildExecutionQueueRepository.countDemand",
    childQueue.countDemand?.bind(childQueue),
  );
  const countErasures = requiredOf(
    "ExecutionLeaseRepository.countUnfinishedErasures",
    executionLeases.countUnfinishedErasures?.bind(executionLeases),
  );
  const countHolds = requiredOf(
    "ExecutionLeaseRepository.countDueHoldActions",
    executionLeases.countDueHoldActions?.bind(executionLeases),
  );
  const queuedRoots = await countQueued(query);
  const children = await countChildren(query);
  const roots = await countRoots(query);
  const duePauseActions = await countPauses(now, query);
  const demand = {
    unleasedRunningRoots:
      roots.unleasedRunningRoots + (await deadInCluster(executionLeases, roots.clusterLeased)),
    unfinishedMoves: roots.unfinishedMoves,
    queuedRoots,
    queuedChildren: children.queued,
    unleasedRunningChildren:
      children.unleasedRunning + (await deadInCluster(executionLeases, children.clusterLeased)),
    duePauseActions,
    dueHoldActions: await countHolds(query),
    ...(await sharedDemandOf(query, () => stores.dueSchedules?.(now), countErasures)),
  };
  const totalWakeDemand = Object.values(demand).reduce((sum, count) => sum + count, 0);
  return { ...demand, totalWakeDemand };
}

const ownBuilds = new WeakMap<object, OwnBuild>();

/** The build of the instance whose stores these are, for its gauges: its metrics are made before its build is. */
export const rememberOwnBuild = (stores: object, own: OwnBuild | undefined): void => {
  if (own !== undefined) ownBuilds.set(stores, own);
};

/**
 * The gauges' read of the queued roots pinned to a build that has no worker (#786); `undefined` for an instance whose store
 * knows no builds.
 */
export const applicationUnclaimableOf =
  (stores: Pick<Infrastructure, "rootQueue">) =>
  async (): Promise<UnclaimableRoots | undefined> => {
    const own = ownBuilds.get(stores);
    if (own === undefined) return undefined;
    const { unclaimableRootsOf } = await lazyLoad(import("./unclaimable-roots.js"));
    return unclaimableRootsOf(stores.rootQueue, own);
  };

/** The read the gauges make: the demand of the application's own workflows on the pool of the instance's own build. */
export const applicationDemandOf =
  (
    stores: DemandStores & Pick<Infrastructure, "schedules">,
    assembled:
      { readonly workflows: readonly { readonly config: { readonly name: string } }[] } | undefined,
  ) =>
  (): Promise<ClusterWakeDemand> =>
    clusterDemandOf(withSchedules(stores, ownBuilds.get(stores)?.application), {
      workflows: assembled?.workflows.map((workflow) => workflow.config.name),
      primaryBuildId: ownBuilds.get(stores)?.sources.buildId,
    });
