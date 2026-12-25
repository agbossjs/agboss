import type { OwnBuild } from "../app/own-build.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { areBackendsDifferent } from "../infrastructure/lease-place.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { UnclaimableRoots } from "./unclaimable-roots.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { ClusterWakeDemand, DemandQuery } from "../infrastructure/wake-demand.js";
import {
  childDemandByRoot,
  DEFAULT_CHILD_DEMAND_MAX_ROOTS,
  DEFAULT_CHILD_DEMAND_MAX_RUNNING_IDS_PER_PAGE,
  DEFAULT_CHILD_DEMAND_PAGE_SIZE,
  MAX_CHILD_DEMAND_PAGE_SIZE,
  requiredOf,
  type ChildDemandPagingOptions,
} from "./child-demand-paged.js";

export {
  DEFAULT_CHILD_DEMAND_MAX_ROOTS,
  DEFAULT_CHILD_DEMAND_MAX_RUNNING_IDS_PER_PAGE,
  DEFAULT_CHILD_DEMAND_PAGE_SIZE,
  MAX_CHILD_DEMAND_PAGE_SIZE,
  type ChildDemandPagingOptions,
};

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
  /** Optional logger for truncation warnings (`metrics.wake-demand-truncated`, never with tenant IDs). */
  readonly log?: FrameworkLog | undefined;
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

/** `stores` with the count of the schedules of `application` (#1615). */
export const withSchedules = (
  stores: DemandStores & Pick<Infrastructure, "schedules">,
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

async function childDemandOf(
  stores: DemandStores,
  query: DemandQuery,
  options: ChildDemandPagingOptions,
): Promise<{
  readonly queuedChildren: number;
  readonly unleasedRunningChildren: number;
  readonly isTruncated: boolean;
}> {
  const { childQueue, rootQueue, executionLeases } = stores;
  const usePaged =
    areBackendsDifferent(rootQueue, childQueue) ||
    (childQueue.countDemand === undefined && childQueue.listDemandByRoot !== undefined);
  if (usePaged) {
    const paged = await childDemandByRoot(stores, query, options);
    return {
      queuedChildren: paged.queued,
      unleasedRunningChildren: paged.unleasedRunning,
      isTruncated: paged.isTruncated,
    };
  }
  const count = requiredOf(
    "ChildExecutionQueueRepository.countDemand",
    childQueue.countDemand?.bind(childQueue),
  );
  const children = await count(query);
  return {
    queuedChildren: children.queued,
    unleasedRunningChildren:
      children.unleasedRunning + (await deadInCluster(executionLeases, children.clusterLeased)),
    isTruncated: false,
  };
}

function finalizeDemand(
  demand: Omit<ClusterWakeDemand, "totalWakeDemand" | "isTruncated">,
  isTruncated: boolean,
  log: FrameworkLog | undefined,
): ClusterWakeDemand {
  const sum = Object.values(demand).reduce((acc, count) => acc + count, 0);
  if (!isTruncated) return { ...demand, totalWakeDemand: sum };
  log?.warn(
    "metrics.wake-demand-truncated",
    "the wake demand scan reached childDemandMaxRoots: totalWakeDemand is fail-closed (>= 1) — raise childDemandMaxRoots or investigate backlog",
  );
  return { ...demand, totalWakeDemand: Math.max(1, sum), isTruncated: true };
}

/**
 * The wake demand of the application over its stores (#786): every source once, each by the store's own count.
 */
export async function clusterDemandOf(
  stores: DemandStores,
  query: DemandQuery = {},
  options: ChildDemandPagingOptions = {},
): Promise<ClusterWakeDemand> {
  const { records, pausedExecutions, rootQueue, executionLeases } = stores;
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
  const countErasures = requiredOf(
    "ExecutionLeaseRepository.countUnfinishedErasures",
    executionLeases.countUnfinishedErasures?.bind(executionLeases),
  );
  const countHolds = requiredOf(
    "ExecutionLeaseRepository.countDueHoldActions",
    executionLeases.countDueHoldActions?.bind(executionLeases),
  );
  const { queuedChildren, unleasedRunningChildren, isTruncated } = await childDemandOf(
    stores,
    query,
    options,
  );
  const roots = await countRoots(query);
  const unleasedRunningRoots =
    roots.unleasedRunningRoots + (await deadInCluster(executionLeases, roots.clusterLeased));
  const shared = await sharedDemandOf(query, () => stores.dueSchedules?.(now), countErasures);
  const demand = {
    unleasedRunningRoots,
    unfinishedMoves: roots.unfinishedMoves,
    queuedRoots: await countQueued(query),
    queuedChildren,
    unleasedRunningChildren,
    duePauseActions: await countPauses(now, query),
    dueHoldActions: await countHolds(query),
    ...shared,
  };
  return finalizeDemand(demand, isTruncated, stores.log);
}

const ownBuilds = new WeakMap<object, OwnBuild>();

/** The build of the instance whose stores these are, for its gauges: its metrics are made before its build is. */
export const rememberOwnBuild = (stores: object, own: OwnBuild | undefined): void => {
  if (own !== undefined) ownBuilds.set(stores, own);
};

/** The gauges' read of the queued roots pinned to a build that has no worker (#786). */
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
    options?: ChildDemandPagingOptions,
  ) =>
  (): Promise<ClusterWakeDemand> =>
    clusterDemandOf(
      withSchedules(stores, ownBuilds.get(stores)?.application),
      {
        workflows: assembled?.workflows.map((workflow) => workflow.config.name),
        primaryBuildId: ownBuilds.get(stores)?.sources.buildId,
      },
      options,
    );
