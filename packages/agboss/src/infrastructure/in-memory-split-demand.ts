import { ExecutionRecordStatus } from "./execution-record-status.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import {
  demandRecordsOf,
  fenceOf,
  isFree,
  isMirrored,
  isMovable,
  isRootRefused,
  leaseOf,
} from "./in-memory-wake-clauses.js";
import { isRefused } from "./in-memory-wake-refusals.js";
import { byBytes } from "./text-order.js";
import type {
  ChildDemandByRootPage,
  ChildDemandRootState,
  DemandQuery,
  RootChildDemandSummary,
} from "./wake-demand.js";
import { WakeRefusalKind } from "./wake-refusals.js";

/** Mutable per-root bucket used while aggregating open children in memory. */
interface GroupBucket {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  queued: number;
  readonly runningIds: string[];
  oldest?: Date | undefined;
}

const DEFAULT_MAX_RUNNING_IDS = 1_000;

function addChildToBucket(
  groups: Map<string, GroupBucket>,
  child: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
    readonly executionId: string;
    readonly queuedAt: Date;
  },
  isQueued: boolean,
): void {
  const key = treeKeyOf(child.tenantId, child.rootExecutionId);
  let group = groups.get(key);
  if (group === undefined) {
    group = {
      tenantId: child.tenantId,
      rootExecutionId: child.rootExecutionId,
      queued: 0,
      runningIds: [],
    };
    groups.set(key, group);
  }
  if (isQueued) {
    group.queued += 1;
    if (group.oldest === undefined || child.queuedAt.getTime() < group.oldest.getTime())
      group.oldest = child.queuedAt;
  } else {
    group.runningIds.push(child.executionId);
  }
}

function collectDemandGroups(
  database: InMemoryDatabase,
  now: Date,
  query: Pick<DemandQuery, "buildId" | "primaryBuildId">,
): Map<string, GroupBucket> {
  const groups = new Map<string, GroupBucket>();
  for (const child of database.childQueue.values()) {
    if (query.buildId !== undefined && child.buildId !== query.buildId) continue;
    const isQueued =
      child.status === ExecutionRecordStatus.Queued &&
      !isRefused(
        database,
        {
          kind: WakeRefusalKind.QueuedChild,
          tenantId: child.tenantId,
          rowId: child.executionId,
        },
        query,
        now,
      );
    const lease = leaseOf(database, child.tenantId, child.executionId);
    const needsCheck =
      child.status === ExecutionRecordStatus.Running && (isFree(lease, now) || isMirrored(lease));
    if (isQueued || needsCheck) addChildToBucket(groups, child, isQueued);
  }
  return groups;
}

function capPageItems(
  slice: readonly (readonly [string, GroupBucket])[],
  maxRunningIds: number,
): { readonly items: RootChildDemandSummary[]; readonly isTruncated: boolean } {
  let remainingIds = maxRunningIds;
  let isTruncated = false;
  const items: RootChildDemandSummary[] = [];
  for (const [, g] of slice) {
    const orderedIds = g.runningIds.sort(byBytes);
    const kept = orderedIds.slice(0, remainingIds);
    if (orderedIds.length > remainingIds) isTruncated = true;
    remainingIds -= kept.length;
    items.push({
      tenantId: g.tenantId,
      rootExecutionId: g.rootExecutionId,
      queued: g.queued,
      runningExecutionIds: kept,
      ...(g.oldest === undefined ? {} : { oldestQueuedAt: g.oldest }),
    });
  }
  return { items, isTruncated };
}

/** `ChildExecutionQueueRepository.listDemandByRoot`: aggregates queued and running children needing lease check per root, paged by `(tenantId, rootExecutionId)`. */
export function childDemandByRootIn(
  database: InMemoryDatabase,
  now: Date,
  query: Pick<DemandQuery, "buildId" | "primaryBuildId">,
  page: {
    readonly limit: number;
    readonly after?: string | undefined;
    readonly maxRunningIds?: number | undefined;
  },
): ChildDemandByRootPage {
  if (!Number.isInteger(page.limit) || page.limit < 1) return { items: [] };
  const groups = collectDemandGroups(database, now, query);
  const sorted = [...groups.entries()]
    .filter(([key]) => page.after === undefined || byBytes(key, page.after) > 0)
    .sort(([a], [b]) => byBytes(a, b));
  const slice = sorted.slice(0, page.limit);
  const { items, isTruncated } = capPageItems(slice, page.maxRunningIds ?? DEFAULT_MAX_RUNNING_IDS);
  const lastKey = slice.at(-1)?.[0];
  return {
    items,
    ...(sorted.length > page.limit &&
    // Stryker disable next-line ConditionalExpression: sorted.length > page.limit implies items is non-empty so lastKey is defined
    lastKey !== undefined
      ? { nextCursor: lastKey }
      : {}),
    ...(isTruncated ? { isTruncated: true } : {}),
  };
}

function rootStateIn(
  database: InMemoryDatabase,
  now: Date,
  tree: ExecutionTree,
  query: DemandQuery,
): ChildDemandRootState {
  const record = demandRecordsOf(database).recordOf(tree);
  const fence = fenceOf(database, tree);
  const matchesWorkflow =
    query.workflows === undefined ||
    (record !== undefined && query.workflows.includes(record.workflow));
  const acceptsQueuedChildren = isMovable(fence) && matchesWorkflow;
  const isRunning =
    acceptsQueuedChildren &&
    record?.status === ExecutionRecordStatus.Running &&
    !isRootRefused(database, record, query, now);
  return {
    tenantId: tree.tenantId,
    rootExecutionId: tree.rootExecutionId,
    acceptsQueuedChildren,
    isRunning,
  };
}

/** `ExecutionRecordRepository.filterChildDemandRoots`. */
export const childDemandRootsIn = (
  database: InMemoryDatabase,
  now: Date,
  trees: readonly ExecutionTree[],
  query: DemandQuery,
): readonly ChildDemandRootState[] => trees.map((tree) => rootStateIn(database, now, tree, query));
