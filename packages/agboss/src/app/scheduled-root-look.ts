import type { Infrastructure } from "../infrastructure/contracts.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../infrastructure/root-execution-queue.repository.js";
import { isOpenRoot } from "../infrastructure/root-queue-results.js";
import { remoteChildSignals } from "../flow/runtime/remote/remote-child-signals.js";
import type { NamedRoot } from "./scheduled-root.js";

/** What a schedule sees of the roots it, or an operator, started (#1615): whether one was queued, and whether it is over. */

const { Queued, Running, Paused } = ExecutionRecordStatus;
const LIVE_STATUSES: readonly string[] = [Queued, Running, Paused];

/** Where a root is looked for: its row, and the status its record has. */
export interface RootStores {
  readonly rootQueue: Pick<RootExecutionQueueRepository, "findByTenantIdAndExecutionId">;
  readonly statusOf: (root: NamedRoot) => Promise<string | undefined>;
}

export const rootStoresOf = ({
  rootQueue,
  records,
}: Pick<Infrastructure, "rootQueue" | "records">): RootStores => ({
  rootQueue,
  statusOf: async ({ tenantId, executionId }) =>
    (await records.findByTenantIdAndRunId(tenantId, executionId))?.status,
});

/**
 * Whether anything says that the root was queued: its row, or the record that outlives it. One that still waits wakes the claims
 * of this process, and when this build queued it, its snapshot is looked after: the instance that queued it may have died before
 * it did either (#1865, #1614).
 */
export async function isRootThere(
  stores: RootStores & {
    /** Looks after what the row of a found root needs. */
    readonly onFound?: ((row: QueuedRootExecution) => Promise<void>) | undefined;
  },
  root: NamedRoot,
): Promise<boolean> {
  const { tenantId, executionId } = root;
  const row = await stores.rootQueue.findByTenantIdAndExecutionId(tenantId, executionId);
  // what an erasure leaves keeps the slot taken (#1689): it started nothing that is known any more, and the slot is told as erased
  if (row?.erased === true) return false;
  if (row !== undefined) await stores.onFound?.(row);
  if (row?.status === Queued) remoteChildSignals.rootQueued();
  return row !== undefined || (await stores.statusOf(root)) !== undefined;
}

/** The row of a root that no worker has started yet; none once it runs, or is over. */
export async function waitingRootOf(
  { rootQueue }: Pick<RootStores, "rootQueue">,
  { tenantId, executionId }: NamedRoot,
): Promise<QueuedRootExecution | undefined> {
  const row = await rootQueue.findByTenantIdAndExecutionId(tenantId, executionId);
  return row?.status === Queued && row.erased !== true ? row : undefined;
}

/**
 * Whether the execution is not over: its record says so — queued, running or resting —, or its row does while no record was
 * written yet. One that nothing knows any more (swept, erased) is over.
 */
export async function isRootLive(stores: RootStores, root: NamedRoot): Promise<boolean> {
  const status = await stores.statusOf(root);
  if (status !== undefined) return LIVE_STATUSES.includes(status);
  const row = await stores.rootQueue.findByTenantIdAndExecutionId(root.tenantId, root.executionId);
  // a row that rested once says `paused` for good, with its end beside it: the record may be gone before it (#1890)
  return row !== undefined && row.erased !== true && isOpenRoot(row);
}
