import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import { ChildPlacement } from "../../flow/child-placement.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import { queuedChild } from "./queued-child.js";

/** What the cases of the `IsolatedWorker` children (#1616) do with a queue; a child's tenant is the first letter of its id. */

export type Store = ChildExecutionQueueRepository;

const START = Date.parse("2026-01-05T09:00:00Z");

/** Queues `A-1` as a child of tenant `A`, `at` seconds after the suite's start; isolated unless `placement` says otherwise. */
export async function save(
  store: Store,
  id: string,
  at: number,
  fields: Parameters<typeof queuedChild>[1] = {},
): Promise<void> {
  await store.saveIfAbsent(
    queuedChild(id, {
      tenantId: tenantOf(id),
      queuedAt: new Date(START + at * 1000),
      placement: ChildPlacement.IsolatedWorker,
      ...fields,
    }),
  );
}

const tenantOf = (id: string): string => id.slice(0, 1);

/** The targeted claim of a fork; the id of the row it got. */
export const claimIsolated = async (
  store: Store,
  id: string,
  fairness: QueueClaimFairness,
): Promise<string | undefined> =>
  (await store.claimIsolatedWorkerByTenantIdAndExecutionId(tenantOf(id), id, undefined, fairness))
    ?.executionId;

export const claimGeneral = async (
  store: Store,
  fairness: QueueClaimFairness,
): Promise<string | undefined> =>
  (await store.claimFirstByStatusQueuedOrderByDepthDesc(undefined, fairness))?.executionId;

export const end = (store: Store, id: string): Promise<boolean> =>
  store.completeByTenantIdAndExecutionId(tenantOf(id), id, {
    status: ExecutionRecordStatus.Answered,
  });

/** The ids a supervisor may start a process for, in order. */
export const listed = async (
  store: Store,
  fairness?: QueueClaimFairness,
  limit = 10,
): Promise<string> =>
  (await store.findQueuedIsolatedWorkerChildren(limit, undefined, fairness))
    .map((row) => row.executionId)
    .join(" ");

export const AnyWorker = { placement: ChildPlacement.AnyWorker } as const;
