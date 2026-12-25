import type { ChildExecutionQueueRepository } from "../infrastructure/child-execution-queue.repository.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import type {
  ChildDemandRootState,
  DemandQuery,
  RootChildDemandSummary,
} from "../infrastructure/wake-demand.js";
import {
  requiredOf,
  resolvedChildDemandPaging,
  type ChildDemandBounds,
  type ChildDemandPagingOptions,
} from "./child-demand-options.js";

export {
  cannotCount,
  DEFAULT_CHILD_DEMAND_MAX_ROOTS,
  DEFAULT_CHILD_DEMAND_MAX_RUNNING_IDS_PER_PAGE,
  DEFAULT_CHILD_DEMAND_PAGE_SIZE,
  MAX_CHILD_DEMAND_PAGE_SIZE,
  requiredOf,
  type ChildDemandPagingOptions,
} from "./child-demand-options.js";

/** Stores read by paged child demand. */
export interface PagedChildDemandStores {
  readonly childQueue: ChildExecutionQueueRepository;
  readonly records: ExecutionRecordRepository;
  readonly executionLeases: ExecutionLeaseRepository;
}

interface Tally {
  queued: number;
  readonly seenRoots: Set<string>;
  readonly runningChildren: ExecutionTree[];
  readonly seenChildren: Set<string>;
  isTruncated: boolean;
}

function accumulateBatch(
  batch: readonly RootChildDemandSummary[],
  states: readonly ChildDemandRootState[],
  maxRunningIds: number,
  tally: Tally,
): void {
  const stateByKey = new Map(
    states.map((state) => [`${state.tenantId}\u0000${state.rootExecutionId}`, state]),
  );
  let remainingIds = maxRunningIds;
  for (const summary of batch) {
    const key = `${summary.tenantId}\u0000${summary.rootExecutionId}`;
    const state = stateByKey.get(key);
    if (state === undefined) continue;
    if (state.acceptsQueuedChildren) tally.queued += summary.queued;
    if (!state.isRunning) continue;
    for (const childId of summary.runningExecutionIds) {
      if (remainingIds <= 0) {
        tally.isTruncated = true;
        break;
      }
      remainingIds -= 1;
      const childKey = `${summary.tenantId}\u0000${childId}`;
      if (tally.seenChildren.has(childKey)) continue;
      tally.seenChildren.add(childKey);
      tally.runningChildren.push({ tenantId: summary.tenantId, rootExecutionId: childId });
    }
  }
}

async function countDeadChildren(
  executionLeases: ExecutionLeaseRepository,
  children: readonly ExecutionTree[],
  pageSize: number,
): Promise<number> {
  if (children.length === 0) return 0;
  const filterLive = requiredOf(
    "ExecutionLeaseRepository.filterLiveLeases",
    executionLeases.filterLiveLeases?.bind(executionLeases),
  );
  const filterRetired = executionLeases.filterRetiredLeases?.bind(executionLeases);
  let dead = 0;
  for (let i = 0; i < children.length; i += pageSize) {
    const chunk = children.slice(i, i + pageSize);
    const live = await filterLive(chunk);
    const notLive = chunk.filter(
      (child) => !live.has(`${child.tenantId}\u0000${child.rootExecutionId}`),
    );
    if (notLive.length === 0) continue;
    const retired = filterRetired === undefined ? undefined : await filterRetired(notLive);
    dead +=
      retired === undefined
        ? notLive.length
        : notLive.filter((child) => !retired.has(`${child.tenantId}\u0000${child.rootExecutionId}`))
            .length;
  }
  return dead;
}

const childQueryOf = (query: DemandQuery): Pick<DemandQuery, "buildId" | "primaryBuildId"> => ({
  ...(query.buildId === undefined ? {} : { buildId: query.buildId }),
  ...(query.primaryBuildId === undefined ? {} : { primaryBuildId: query.primaryBuildId }),
});

function takeFreshRoots(
  batch: readonly RootChildDemandSummary[],
  seen: Set<string>,
): RootChildDemandSummary[] {
  return batch.filter((item) => {
    const key = `${item.tenantId}\u0000${item.rootExecutionId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

type FilterRoots = NonNullable<ExecutionRecordRepository["filterChildDemandRoots"]>;

/** Adds the roots of `batch` that no page before had. */
async function countBatch(
  batch: readonly RootChildDemandSummary[],
  filterRoots: FilterRoots,
  query: DemandQuery,
  maxRunningIds: number,
  tally: Tally,
): Promise<void> {
  const fresh = takeFreshRoots(batch, tally.seenRoots);
  if (fresh.length === 0) return;
  const trees = fresh.map(({ tenantId, rootExecutionId }) => ({ tenantId, rootExecutionId }));
  accumulateBatch(fresh, await filterRoots(trees, query), maxRunningIds, tally);
}

/** Whether roots were left out for the bound on them. */
async function scanDemandPages(
  listByRoot: NonNullable<ChildExecutionQueueRepository["listDemandByRoot"]>,
  filterRoots: FilterRoots,
  query: DemandQuery,
  bounds: ChildDemandBounds,
  tally: Tally,
): Promise<boolean> {
  const childQuery = childQueryOf(query);
  let scanned = 0;
  let after: string | undefined;
  while (scanned < bounds.maxRoots) {
    const remaining = bounds.maxRoots - scanned;
    const limit = Math.min(bounds.pageSize, remaining);
    const page = await listByRoot(childQuery, {
      limit,
      maxRunningIds: bounds.maxRunningIds,
      ...(after === undefined ? {} : { after }),
    });
    if (page.isTruncated === true) tally.isTruncated = true;
    const batch = page.items.slice(0, remaining);
    // an empty page with a cursor: the store passed over that many roots at least, and more may follow
    scanned += batch.length === 0 ? limit : batch.length;
    await countBatch(batch, filterRoots, query, bounds.maxRunningIds, tally);
    if (page.items.length > remaining) return true;
    if (page.nextCursor === undefined) return false;
    after = page.nextCursor;
  }
  return true;
}

/** Reads off-database child demand page by page, filtering roots in DB and child leases in batches (#786). */
export async function childDemandByRoot(
  stores: PagedChildDemandStores,
  query: DemandQuery,
  options: ChildDemandPagingOptions,
): Promise<{
  readonly queued: number;
  readonly unleasedRunning: number;
  readonly isTruncated: boolean;
}> {
  const listByRoot = requiredOf(
    "ChildExecutionQueueRepository.listDemandByRoot",
    stores.childQueue.listDemandByRoot?.bind(stores.childQueue),
  );
  const filterRoots = requiredOf(
    "ExecutionRecordRepository.filterChildDemandRoots",
    stores.records.filterChildDemandRoots?.bind(stores.records),
  );
  const bounds = resolvedChildDemandPaging(options);
  const tally: Tally = {
    queued: 0,
    seenRoots: new Set(),
    runningChildren: [],
    seenChildren: new Set(),
    isTruncated: false,
  };
  const rootsTruncated = await scanDemandPages(listByRoot, filterRoots, query, bounds, tally);
  const unleasedRunning = await countDeadChildren(
    stores.executionLeases,
    tally.runningChildren,
    bounds.pageSize,
  );
  return {
    queued: tally.queued,
    unleasedRunning,
    isTruncated: rootsTruncated || tally.isTruncated,
  };
}
