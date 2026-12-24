import { CLUSTER_LEASE_EXPIRY } from "./cluster-lease-types.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import {
  treeKeyOf,
  type ExecutionLeaseRow,
  type InMemoryDatabase,
  type TreeFenceRow,
} from "./in-memory-database.js";
import type { DemandRecord, DemandRecords } from "./in-memory-demand-records.js";
import { isRefused } from "./in-memory-wake-refusals.js";
import { isAtOrBefore } from "./instants.js";
import type { DemandQuery } from "./wake-demand.js";
import { WakeRefusalKind } from "./wake-refusals.js";

/** What the wake demand (#786) asks of a tree's rows in memory: the rules of `sqlite/sqlite-wake-clauses.ts`. */

export const isIn = ({ status }: Pick<DemandRecord, "status">, one: string): boolean =>
  status === one;

export const isFrozen = (fence: TreeFenceRow | undefined): boolean =>
  fence?.externalPause !== undefined || fence?.hold !== undefined;
/** A cancel or a stop ends a tree whatever freezes it. */
export const isEnding = (fence: TreeFenceRow | undefined): boolean =>
  fence?.cancelRequestedAt !== undefined || fence?.stopMode !== undefined;
export const isErased = (fence: TreeFenceRow | undefined): boolean => fence?.erasedAt !== undefined;
export const isMovable = (fence: TreeFenceRow | undefined): boolean =>
  !isErased(fence) && (!isFrozen(fence) || isEnding(fence));
/** A root whose record says `running` under an operator's pause: a worker writes that it rests. A held one is the hold policy's. */
export const isRootMovable = (fence: TreeFenceRow | undefined): boolean =>
  !isErased(fence) && (fence?.hold === undefined || isEnding(fence));

export const isMirrored = (row: ExecutionLeaseRow | undefined): boolean =>
  row?.released === false && row.lease.expiresAt.getTime() === CLUSTER_LEASE_EXPIRY.getTime();
export const isRetired = (row: ExecutionLeaseRow | undefined): boolean => row?.isRetired === true;
/** Whether an acquire gets the lease at `now`. */
export const isFree = (row: ExecutionLeaseRow | undefined, now: Date): boolean =>
  row === undefined ||
  (!isRetired(row) && (row.released || isAtOrBefore(row.lease.expiresAt, now)));

/** The records the in-memory record store shows; a database without one cannot count: rejected, never 0. */
export function demandRecordsOf(database: InMemoryDatabase): DemandRecords {
  const records = database.demandRecords;
  if (records === undefined)
    throw new Error(
      "the in-memory stores cannot count the wake demand: no in-memory record store shares their database",
    );
  return records;
}

export const fenceOf = (
  database: InMemoryDatabase,
  tree: ExecutionTree,
): TreeFenceRow | undefined =>
  database.treeFences.get(treeKeyOf(tree.tenantId, tree.rootExecutionId));
export const leaseOf = (
  database: InMemoryDatabase,
  tenantId: string,
  executionId: string,
): ExecutionLeaseRow | undefined => database.executionLeases.get(treeKeyOf(tenantId, executionId));

/** Whether `query` asks for the tree; `record`: its root's, `undefined` when it has none and is asked for all the same. */
export function isAsked(
  records: DemandRecords,
  tree: ExecutionTree,
  record: DemandRecord | undefined,
  { buildId, workflows }: DemandQuery,
): boolean {
  if (record !== undefined && workflows !== undefined && !workflows.includes(record.workflow))
    return false;
  return buildId === undefined || records.buildOf(tree) === buildId;
}

/** Whether a worker has refused the root (#786), as work to continue or as an end to make. */
export function isRootRefused(
  database: InMemoryDatabase,
  { tenantId, rootExecutionId, status }: DemandRecord,
  query: DemandQuery,
  now: Date,
): boolean {
  const isAtWork = isIn({ status }, "running") || isIn({ status }, "paused");
  const isEnd = !isAtWork || isEnding(fenceOf(database, { tenantId, rootExecutionId }));
  const kind = isEnd ? WakeRefusalKind.Ending : WakeRefusalKind.Root;
  return isRefused(database, { kind, tenantId, rowId: rootExecutionId }, query, now);
}
