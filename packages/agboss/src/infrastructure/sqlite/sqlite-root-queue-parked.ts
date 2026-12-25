import type { DatabaseSync } from "node:sqlite";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { RunningRootPage } from "../root-queue-results.js";
import { ROOT_LEVEL } from "../tenant-fairness.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { PARKED, rootPageOf } from "./sqlite-root-queue-reads.js";
import { givenBack } from "./sqlite-tenant-queue-state.js";

/** Parking a root that never began, and queueing it again (#1890): each one write of the row, so a claim and a park of one row never both win. */

interface RootKey {
  readonly tenantId: string;
  readonly executionId: string;
}

interface ParkedClaim extends RootKey {
  readonly claimedAt: Date | undefined;
}

/**
 * The root parked — `Queued`, or still the claim made at `claimedAt`, whose charge its tenant gets back with it (#1616) —; `true` when
 * this call did it.
 */
export const parked = (connection: SqliteConnection, root: ParkedClaim): boolean =>
  connection.transaction(() => parkedRow(connection.database, root));

function parkedRow(
  database: DatabaseSync,
  { tenantId, executionId, claimedAt }: ParkedClaim,
): boolean {
  const { Paused, Queued, Running } = ExecutionRecordStatus;
  const from = claimedAt === undefined ? [Queued] : [Running, claimedAt.getTime()];
  if (claimedAt !== undefined)
    givenBack(database, ROOT_LEVEL, { tenantId, executionId, claimedAt: claimedAt.getTime() });
  const { changes } = database
    .prepare(
      `UPDATE root_execution_queue SET status = ?, instance_id = NULL, claimed_at = NULL,
         is_waiting = NULL, fair_charge = NULL
       WHERE tenant_id = ? AND execution_id = ? AND status = ?${claimedAt === undefined ? "" : " AND claimed_at = ?"}`,
    )
    .run(Paused, tenantId, executionId, ...from);
  return Number(changes) === 1;
}

/** The parked root queued again, at its first `queued_at`; `true` when this call did it. */
export function unparked(database: DatabaseSync, { tenantId, executionId }: RootKey): boolean {
  const { changes } = database
    .prepare(
      `UPDATE root_execution_queue SET status = ? WHERE tenant_id = ? AND execution_id = ? AND ${PARKED}`,
    )
    .run(ExecutionRecordStatus.Queued, tenantId, executionId);
  return Number(changes) === 1;
}

/** The parked roots, a page at a time in key order. */
export const parkedPageOf = (
  database: DatabaseSync,
  limit: number,
  after?: string,
): RunningRootPage => rootPageOf(database, PARKED, limit, after);
