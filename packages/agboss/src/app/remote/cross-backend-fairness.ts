import { StoreError, StoreErrorKind } from "../../core/error-families/store-errors.js";
import type { QueueFairness } from "../../application/queue-fairness.js";
import type { Infrastructure } from "../../infrastructure/contracts.js";
import { areBackendsDifferent, isQueueLeasesElsewhere } from "../../infrastructure/lease-place.js";
import { countsRowsAtWork, type QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";

/** Extra fairness wiring fields added when root and child queues may be on different backends (#1616). */
export function splitFairnessPartsOf(
  infrastructure: Pick<Infrastructure, "executionLeases" | "rootQueue" | "childQueue">,
): {
  readonly rootQueue?: Pick<RootExecutionQueueRepository, "activeCountsByTenant">;
  readonly childQueue?: Pick<ChildExecutionQueueRepository, "activeCountsByTenant">;
  readonly rootLeasesElsewhere?: boolean;
  readonly childLeasesElsewhere?: boolean;
} {
  if (!areBackendsDifferent(infrastructure.rootQueue, infrastructure.childQueue)) return {};
  return {
    rootQueue: infrastructure.rootQueue,
    childQueue: infrastructure.childQueue,
    rootLeasesElsewhere: isQueueLeasesElsewhere(
      infrastructure.rootQueue,
      infrastructure.executionLeases,
    ),
    childLeasesElsewhere: isQueueLeasesElsewhere(
      infrastructure.childQueue,
      infrastructure.executionLeases,
    ),
  };
}

/** Returns `"cluster"` or `"instance"` when a cap holds back queued rows on `queue`. */
export async function holdingScopeOf(
  queue: { hasQueuedUnderCap?(fairness: QueueClaimFairness): Promise<boolean> },
  asked: QueueClaimFairness,
): Promise<"cluster" | "instance" | undefined> {
  const { excludeTenantIds, ...cluster } = asked;
  if (
    cluster.maxConcurrentPerTenant !== undefined &&
    (await queue.hasQueuedUnderCap?.(cluster)) === false
  )
    return "cluster";
  return excludeTenantIds !== undefined && (await queue.hasQueuedUnderCap?.(asked)) === false
    ? "instance"
    : undefined;
}

/** Reads non-empty active counts from the opposite queue backend when split (#1616). */
export async function externalActiveCountsOf(
  queue: "root" | "child",
  rootQueue: Pick<RootExecutionQueueRepository, "activeCountsByTenant"> | undefined,
  childQueue: Pick<ChildExecutionQueueRepository, "activeCountsByTenant"> | undefined,
  areLeasesElsewhere?: boolean,
): Promise<ReadonlyMap<string, number> | undefined> {
  if (rootQueue === undefined || childQueue === undefined) return undefined;
  const other = queue === "root" ? childQueue : rootQueue;
  const counts = await other.activeCountsByTenant?.(
    areLeasesElsewhere === true ? { areLeasesElsewhere: true } : undefined,
  );
  return counts !== undefined && counts.size > 0 ? counts : undefined;
}

/** What split-backend claim wiring reads of the two queues and their lease colocation (#1616). */
export interface SplitFairnessParts {
  readonly rootQueue?: Pick<RootExecutionQueueRepository, "activeCountsByTenant"> | undefined;
  readonly childQueue?: Pick<ChildExecutionQueueRepository, "activeCountsByTenant"> | undefined;
  readonly rootLeasesElsewhere?: boolean | undefined;
  readonly childLeasesElsewhere?: boolean | undefined;
}

/** Builds a queue's claim fairness with its own lease colocation flag and opposite backend's active counts. */
export async function splitClaimFor(
  queue: "root" | "child",
  base: QueueClaimFairness,
  parts: SplitFairnessParts,
): Promise<QueueClaimFairness> {
  const isRoot = queue === "root";
  const ownElsewhere = isRoot ? parts.rootLeasesElsewhere : parts.childLeasesElsewhere;
  const otherElsewhere = isRoot ? parts.childLeasesElsewhere : parts.rootLeasesElsewhere;
  const ext = await externalActiveCountsOf(
    queue,
    parts.rootQueue,
    parts.childQueue,
    otherElsewhere,
  );
  return {
    strategy: base.strategy,
    ...(base.maxConcurrentPerTenant === undefined
      ? {}
      : { maxConcurrentPerTenant: base.maxConcurrentPerTenant }),
    ...(base.excludeTenantIds === undefined ? {} : { excludeTenantIds: base.excludeTenantIds }),
    ...(ownElsewhere === true ? { areLeasesElsewhere: true } : {}),
    ...(ext === undefined ? {} : { externalActiveByTenant: ext }),
  };
}

/**
 * Refuses at startup a split-backend deployment whose fairness counts rows at work (`maxConcurrentPerTenant` or
 * `TenantLeastInFlight`) when either queue lacks `activeCountsByTenant` — never silently allow `2 × K` (#1616).
 */
export function assertCrossBackendFairness(
  settings: QueueFairness,
  infrastructure: Pick<Infrastructure, "rootQueue" | "childQueue">,
): void {
  if (!countsRowsAtWork(settings.balancing, settings.maxConcurrentPerTenant)) return;
  const { rootQueue, childQueue } = infrastructure;
  if (!areBackendsDifferent(rootQueue, childQueue)) return;
  const reason =
    settings.maxConcurrentPerTenant !== undefined ? "maxConcurrentPerTenant" : settings.balancing;
  if (typeof rootQueue.activeCountsByTenant !== "function") {
    throw StoreError.of(StoreErrorKind.DeploymentUnsupported, {
      message:
        `root and child queues are on different backends and queueFairness uses ${reason}, ` +
        "which needs RootExecutionQueueRepository.activeCountsByTenant: upgrade the root queue store package",
    });
  }
  if (typeof childQueue.activeCountsByTenant !== "function") {
    throw StoreError.of(StoreErrorKind.DeploymentUnsupported, {
      message:
        `root and child queues are on different backends and queueFairness uses ${reason}, ` +
        "which needs ChildExecutionQueueRepository.activeCountsByTenant: upgrade the child queue store package",
    });
  }
}
