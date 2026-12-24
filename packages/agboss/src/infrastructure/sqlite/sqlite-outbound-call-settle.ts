import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ActorShape, actorIdsOf } from "../../core/actors/actor-shapes.js";
import { OUTBOUND_CALLS_ACTORS, actorsOf } from "../../core/actors/sqlite-actors.js";
import { settledOf } from "../outbound-call-changes.js";
import type {
  OutboundCallRecord,
  OutboundCallSettling,
  StalePendingCalls,
} from "../outbound-call-record.js";
import { oneRowChanged } from "./sqlite-connection.js";
import { PENDING_FROM, recordOf, SENT_KEY } from "./sqlite-outbound-call-schema.js";

/** What reads and ends a call outside its lease, on the SQLite file: `settledInFile` inside the caller's `BEGIN IMMEDIATE`. */

const Place = z.object({ seq: z.number().int() });
const Counted = z.object({ count: z.number().int() });

const PENDING = `status = 'pending' AND erased = 0 AND ${PENDING_FROM} < ?`;

/** The tenant's call sent with `idempotencyKey`, and its row; none when its data was erased. */
export function sentWith(
  database: DatabaseSync,
  tenantId: string,
  idempotencyKey: string,
): { readonly seq: number; readonly record: OutboundCallRecord } | undefined {
  const row = database
    .prepare(
      `SELECT seq, record FROM outbound_calls WHERE tenant_id = ? AND ${SENT_KEY} = ? AND erased = 0 ORDER BY seq LIMIT 1`,
    )
    .get(tenantId, idempotencyKey);
  return row === undefined ? undefined : { seq: Place.parse(row).seq, record: recordOf(row) };
}

/** The call ended as `settling` says, while it is as its caller read it. */
export function settledInFile(
  database: DatabaseSync,
  settling: OutboundCallSettling,
  endedAt: string,
): boolean {
  const found = sentWith(database, settling.tenantId, settling.idempotencyKey);
  const settled = found === undefined ? undefined : settledOf(found.record, settling, endedAt);
  if (found === undefined || settled === undefined) return false;
  const actors = actorsOf(database);
  // an operator who was anonymised never comes back under their id (#1471)
  const record = actors.guard.value(settling.tenantId, ActorShape.OutboundCall, settled);
  const { changes } = database
    .prepare("UPDATE outbound_calls SET status = ?, expires_at = ?, record = ? WHERE seq = ?")
    .run(record.status, settling.expiresAt?.getTime() ?? null, JSON.stringify(record), found.seq);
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
      `SELECT record FROM outbound_calls WHERE ${PENDING} ORDER BY ${PENDING_FROM}, seq LIMIT 1`,
    )
    .get(from);
  return { count, ...(oldest === undefined ? {} : { oldest: recordOf(oldest) }) };
}
