import type { InMemoryDatabase } from "./in-memory-database.js";
import { pendingFrom, settledOf } from "./outbound-call-changes.js";
import type {
  OutboundCallRecord,
  OutboundCallSettling,
  StalePendingCalls,
} from "./outbound-call-record.js";
import { OutboundCallStatus } from "./outbound-call-status.js";

/** What reads and ends a call outside its lease, in an in-memory database: each one synchronous step. */

/** The calls whose data was not erased, with their rows. */
const kept = (database: InMemoryDatabase) =>
  [...database.outboundCalls]
    .filter(([row]) => database.outboundCallScopes.get(row)?.isErased !== true)
    .map(([row, record]) => ({ row, record }));

/** The tenant's call sent with `idempotencyKey`, and its row. */
export const inMemorySentWith = (
  database: InMemoryDatabase,
  tenantId: string,
  idempotencyKey: string,
): { readonly row: string; readonly record: OutboundCallRecord } | undefined =>
  kept(database).find(
    ({ record }) => record.tenantId === tenantId && record.idempotencyKey === idempotencyKey,
  );

/** The call ended as `settling` says, while it is as its caller read it. */
export function inMemorySettled(
  database: InMemoryDatabase,
  settling: OutboundCallSettling,
  endedAt: string,
): boolean {
  const found = inMemorySentWith(database, settling.tenantId, settling.idempotencyKey);
  const settled = found === undefined ? undefined : settledOf(found.record, settling, endedAt);
  if (found === undefined || settled === undefined) return false;
  database.outboundCalls.set(found.row, structuredClone(settled));
  database.outboundCallExpiries.set(found.row, settling.expiresAt?.getTime() ?? null);
  return true;
}

/** The pending calls whose current attempt started before `before`: how many, and the oldest. */
export function inMemoryPendingSince(database: InMemoryDatabase, before: Date): StalePendingCalls {
  const from = before.toISOString();
  const stale = kept(database)
    .map(({ record }) => record)
    .filter((call) => call.status === OutboundCallStatus.Pending && pendingFrom(call) < from)
    .sort((left, right) => pendingFrom(left).localeCompare(pendingFrom(right)));
  const [oldest] = stale;
  return {
    count: stale.length,
    ...(oldest === undefined ? {} : { oldest: structuredClone(oldest) }),
  };
}
