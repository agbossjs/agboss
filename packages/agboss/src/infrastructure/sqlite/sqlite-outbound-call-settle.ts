import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ActorShape, actorIdsOf } from "../../core/actors/actor-shapes.js";
import { OUTBOUND_CALLS_ACTORS, actorsOf } from "../../core/actors/sqlite-actors.js";
import { counterKeyOf, type CostCounter } from "../cost-ledger.repository.js";
import { settledOf } from "../outbound-call-changes.js";
import type {
  OutboundCallRecord,
  OutboundCallSettling,
  PendingCallCost,
  StalePendingCalls,
} from "../outbound-call-record.js";
import { oneRowChanged } from "./sqlite-connection.js";
import {
  LISTED_COLUMNS,
  listedRecordOf,
  PENDING_FROM,
  READ_COLUMNS,
  recordOf,
  recordTextOf,
  SENT_KEY,
} from "./sqlite-outbound-call-schema.js";

/** What reads and ends a call outside its lease, on the SQLite file: `settledInFile` inside the caller's `BEGIN IMMEDIATE`. */

const Place = z.object({ seq: z.number().int() });
const Counted = z.object({ count: z.number().int() });

const PENDING = `status = 'pending' AND erased = 0 AND ${PENDING_FROM} < ?`;
const PENDING_WITH_COST =
  "status = 'pending' AND erased = 0 AND json_valid(record) AND json_type(record, '$.cost') = 'object'";

/** The tenant's rows sent with `idempotencyKey`, a pending one first, then the last; none whose data was erased. */
export const sentWith = (
  database: DatabaseSync,
  tenantId: string,
  idempotencyKey: string,
): readonly { readonly seq: number; readonly record: OutboundCallRecord }[] =>
  database
    .prepare(
      `SELECT ${READ_COLUMNS} FROM outbound_calls WHERE tenant_id = ? AND ${SENT_KEY} = ? AND erased = 0 ORDER BY status = 'pending' DESC, seq DESC`,
    )
    .all(tenantId, idempotencyKey)
    .map((row) => ({ seq: Place.parse(row).seq, record: recordOf(row) }));

/** The call ended as `settling` says, while it is as its caller read it. */
export function settledInFile(
  database: DatabaseSync,
  settling: OutboundCallSettling,
  endedAt: string,
): boolean {
  const [found] = sentWith(database, settling.tenantId, settling.idempotencyKey).flatMap(
    ({ seq, record }) => {
      const settled = settledOf(record, settling, endedAt);
      return settled === undefined ? [] : [{ seq, settled }];
    },
  );
  if (found === undefined) return false;
  const actors = actorsOf(database);
  // an operator who was anonymised never comes back under their id (#1471)
  const record = actors.guard.value(settling.tenantId, ActorShape.OutboundCall, found.settled);
  const { changes } = database
    .prepare("UPDATE outbound_calls SET status = ?, expires_at = ?, record = ? WHERE seq = ?")
    .run(record.status, settling.expiresAt?.getTime() ?? null, recordTextOf(record), found.seq);
  const named = actorIdsOf(ActorShape.OutboundCall, record);
  actors.index(OUTBOUND_CALLS_ACTORS, settling.tenantId, [found.seq], named);
  return oneRowChanged(changes);
}

/** The pending calls whose current attempt started before `before`: how many, and the oldest. */
export function pendingInFile(database: DatabaseSync, before: Date): StalePendingCalls {
  const from = before.toISOString();
  const { count } = Counted.parse(
    database.prepare(`SELECT COUNT(*) AS count FROM outbound_calls WHERE ${PENDING}`).get(from),
  );
  const oldest = database
    .prepare(
      `SELECT ${LISTED_COLUMNS} FROM outbound_calls WHERE ${PENDING} ORDER BY ${PENDING_FROM}, seq LIMIT 1`,
    )
    .get(from);
  return { count, ...(oldest === undefined ? {} : { oldest: listedRecordOf(oldest) }) };
}

/** Every pending, not erased call of every tenant matching at least one counter in `counters` (#1843). */
export function pendingByCountersInFile(
  database: DatabaseSync,
  counters: readonly CostCounter[],
): readonly PendingCallCost[] {
  if (counters.length === 0) return [];
  const wanted = new Set(counters.map(counterKeyOf));
  const matches: PendingCallCost[] = [];
  for (const row of database
    .prepare(`SELECT ${LISTED_COLUMNS} FROM outbound_calls WHERE ${PENDING_WITH_COST}`)
    .all()) {
    const record = listedRecordOf(row);
    if (record.cost === undefined) continue;
    if (!record.cost.counters.some((counter) => wanted.has(counterKeyOf(counter)))) continue;
    matches.push({
      tenantId: record.tenantId,
      idempotencyKey: record.idempotencyKey,
      cost: record.cost,
    });
  }
  return matches;
}
