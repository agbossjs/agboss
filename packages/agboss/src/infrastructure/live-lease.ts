import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { OutboundCallLeaseState } from "./execution-audit-log.repository.js";
import type { OutboundCallLease } from "./outbound-call-record.js";

/**
 * The state of a lease that wrote a pending outbound call (#508), loaded on the first check — in
 * memory and on SQLite. Live while `expiresAt > now`, the one boundary of every lease check (#534); an
 * expired one (`now >= expiresAt`) is closed by the check itself, in the same atomic step:
 * released at its token — marked closed by a check (in memory `isClosedByCheck`, on SQLite `released = 2`), so
 * the next take still names its holder and token (`takenOverFrom`) — and its holder can neither
 * renew it nor write under it again.
 */

/** A lease row as read here. */
const LeaseRow = z.object({
  lease_epoch: z.number(),
  released: z.number(),
  holder_instance_id: z.string(),
});

/** The in-memory store's `leaseStateOf`: one synchronous step on the shared database. */
export function inMemoryLeaseStateOf(
  database: InMemoryDatabase,
  lease: OutboundCallLease,
  now: Date,
): OutboundCallLeaseState {
  const key = treeKeyOf(lease.tenantId, lease.leaseExecutionId);
  const row = database.executionLeases.get(key);
  const isOther =
    lease.holderInstanceId !== undefined && row?.lease.holderInstanceId !== lease.holderInstanceId;
  if (row === undefined || row.released || row.lease.token !== lease.token || isOther)
    return OutboundCallLeaseState.Ended;
  if (row.lease.expiresAt > now) return OutboundCallLeaseState.Live;
  database.executionLeases.set(key, { ...row, released: true, isClosedByCheck: true });
  return OutboundCallLeaseState.LeaseClosed;
}

/**
 * The SQLite store's `leaseStateOf`: the close is one conditional `UPDATE` (still at `token`, not
 * released, expired) — one row changed is `LeaseClosed`; else the row read after it says `Live` (a
 * renewal landed first) or `Ended`.
 */
export function sqliteLeaseStateOf(
  database: DatabaseSync,
  lease: OutboundCallLease,
  now: Date,
): OutboundCallLeaseState {
  const { tenantId, leaseExecutionId, token } = lease;
  // #1689: a caller that names the holder reads (and closes) only that holder's lease at its token
  const holder = lease.holderInstanceId ?? null;
  const closed = database
    .prepare(
      `UPDATE execution_leases SET released = 2 WHERE tenant_id = ? AND root_execution_id = ? AND lease_epoch = ?
       AND (? IS NULL OR holder_instance_id = ?) AND released = 0 AND expires_at <= ?`,
    )
    .run(tenantId, leaseExecutionId, token, holder, holder, now.getTime());
  if (closed.changes === 1) return OutboundCallLeaseState.LeaseClosed;
  const row = database
    .prepare(
      "SELECT lease_epoch, released, holder_instance_id FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?",
    )
    .get(tenantId, leaseExecutionId);
  const found = row === undefined ? undefined : LeaseRow.parse(row);
  const isHolder = holder === null || found?.holder_instance_id === holder;
  return found?.released === 0 && found.lease_epoch === token && isHolder
    ? OutboundCallLeaseState.Live
    : OutboundCallLeaseState.Ended;
}
