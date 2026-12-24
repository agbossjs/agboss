import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease-contract.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import type { EnqueueRootOutcome } from "../../infrastructure/root-queue-results.js";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import { cappedAt, neededOf } from "./queue-fairness-subject.js";
import { queuedChild } from "./queued-child.js";
import { queuedRoot } from "./queued-root.js";

/** What the cases of the cap two queues share (#1616) do with a set of stores; the tenant is `A` where none is named. */

/** The stores of one instance that keep their rows in one backing store. */
export interface TenantCapStores {
  readonly rootQueue: RootExecutionQueueRepository;
  readonly childQueue: ChildExecutionQueueRepository;
  /** The leases, when the same backing store keeps them: a set without them skips the cases of an expired lease and a hold. */
  readonly leases?: ExecutionLeaseRepository;
}

const START = Date.parse("2026-01-05T09:00:00Z");
const at = (second: number): Date => new Date(START + second * 1000);
const ANSWERED = ExecutionRecordStatus.Answered;

export const saveRoot = (
  { rootQueue }: TenantCapStores,
  executionId: string,
  second: number,
  tenantId = "A",
): Promise<EnqueueRootOutcome> =>
  rootQueue.enqueue(
    queuedRoot(executionId, { tenantId, threadId: executionId, queuedAt: at(second) }),
  );

/** Saves the child `executionId` of `parent` in the tree of `root`. */
export const saveChild = (
  { childQueue }: TenantCapStores,
  executionId: string,
  second: number,
  tree: {
    readonly root: string;
    readonly parent?: string;
    readonly depth?: number;
    readonly tenant?: string;
  },
): Promise<boolean> =>
  childQueue.saveIfAbsent(
    queuedChild(executionId, {
      tenantId: tree.tenant ?? "A",
      rootExecutionId: tree.root,
      parentExecutionId: tree.parent ?? tree.root,
      depth: tree.depth ?? 2,
      queuedAt: at(second),
    }),
  );

export const claimRoot = async (
  { rootQueue }: TenantCapStores,
  fairness: QueueClaimFairness = cappedAt(1),
): Promise<string | undefined> =>
  (await rootQueue.claimNextQueued(undefined, undefined, fairness))?.executionId;

export const claimChild = async (
  { childQueue }: TenantCapStores,
  fairness: QueueClaimFairness = cappedAt(1),
): Promise<string | undefined> =>
  (await childQueue.claimFirstByStatusQueuedOrderByDepthDesc(undefined, fairness))?.executionId;

export const endRoot = (
  { rootQueue }: TenantCapStores,
  id: string,
  status: ExecutionRecordStatus = ANSWERED,
): Promise<boolean> => rootQueue.completeByTenantIdAndExecutionId("A", id, status);

export const endChild = (
  { childQueue }: TenantCapStores,
  id: string,
  status: typeof ANSWERED | ExecutionRecordStatus.Paused = ANSWERED,
): Promise<boolean> => childQueue.completeByTenantIdAndExecutionId("A", id, { status });

export const markRoot = (
  { rootQueue }: TenantCapStores,
  id: string,
  isWaiting: boolean,
  token = 1,
): Promise<boolean> =>
  neededOf("markWaitingForChildren", rootQueue.markWaitingForChildren?.("A", id, isWaiting, token));

export const markChild = (
  { childQueue }: TenantCapStores,
  id: string,
  isWaiting: boolean,
  token = 1,
): Promise<boolean> =>
  neededOf(
    "markWaitingForChildren",
    childQueue.markWaitingForChildren?.("A", id, isWaiting, token),
  );

/** The runs of one of the two queues, as the cases that hold for both use them. */
export interface CappedRuns {
  /** Shown in the case's name: "root". */
  readonly kind: "child" | "root";
  readonly save: (stores: TenantCapStores, id: string, second: number) => Promise<unknown>;
  readonly claim: typeof claimRoot;
  readonly end: (stores: TenantCapStores, id: string) => Promise<boolean>;
  readonly pause: (stores: TenantCapStores, id: string) => Promise<boolean>;
  readonly mark: typeof markRoot;
  readonly hasRoom: (stores: TenantCapStores) => Promise<boolean>;
}

const { Paused } = ExecutionRecordStatus;

/** Both queues, each with the runs of the tenant `A`. */
export const CAPPED_RUNS: readonly CappedRuns[] = [
  {
    kind: "root",
    save: saveRoot,
    claim: claimRoot,
    end: endRoot,
    pause: (stores, id) => endRoot(stores, id, Paused),
    mark: markRoot,
    hasRoom: ({ rootQueue }) =>
      neededOf("hasQueuedUnderCap", rootQueue.hasQueuedUnderCap?.(cappedAt(1))),
  },
  {
    kind: "child",
    save: (stores, id, second) => saveChild(stores, id, second, { root: "gone" }),
    claim: claimChild,
    end: endChild,
    pause: (stores, id) => endChild(stores, id, Paused),
    mark: markChild,
    hasRoom: ({ childQueue }) =>
      neededOf("hasQueuedUnderCap", childQueue.hasQueuedUnderCap?.(cappedAt(1))),
  },
];
