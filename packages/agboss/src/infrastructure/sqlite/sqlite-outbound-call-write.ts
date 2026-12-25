import type { DatabaseSync } from "node:sqlite";
import type { EffectKey } from "../fenced-effect.repository.js";
import type { OutboundCallRecord } from "../outbound-call-record.js";
import { checkSqliteCancel, oneRowChanged } from "./sqlite-connection.js";
import {
  AS_READ,
  OUTBOUND_CALL_COLUMNS,
  recordFound,
  ROW,
  type FoundCall,
} from "./sqlite-outbound-call-schema.js";

/**
 * Writes `changed` as the key's intent, under the key's token (inside a fenced transaction) — only
 * while that very row (its `seq`: a step may have several, #1868) is still `found` (its status, attempt and attempt owner repeated in the `WHERE`).
 * The reference for a port to a store with row locks: here `found` was read in this same `BEGIN
 * IMMEDIATE` transaction, so exactly one row changes — any other count is a bug, thrown (#626).
 */
export function writtenOver(
  database: DatabaseSync,
  key: EffectKey,
  {
    changed,
    found,
    expiresAt,
  }: {
    readonly changed: OutboundCallRecord;
    readonly found: FoundCall;
    readonly expiresAt: number | null;
  },
): true {
  const record = { ...changed, token: key.token, leaseExecutionId: key.leaseExecutionId };
  const { changes } = database
    .prepare(
      `UPDATE outbound_calls SET status = ?, expires_at = ?, record = ? WHERE seq = ? AND ${AS_READ}`,
    )
    .run(
      record.status,
      expiresAt,
      JSON.stringify(record),
      found[ROW],
      found.status,
      found.attempt,
      found.attemptOwner,
    );
  return oneRowChanged(changes);
}

/** Writes the key's new intent: read absent in this same fenced transaction, so the insert cannot be ignored. */
export function insertedIntent(
  database: DatabaseSync,
  key: EffectKey,
  record: OutboundCallRecord,
): true {
  const { changes } = database
    .prepare(
      `INSERT OR IGNORE INTO outbound_calls (${OUTBOUND_CALL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    )
    .run(
      ...[key.scopeKey, key.idempotencyKey, key.name, key.tenantId, record.rootExecutionId],
      ...[record.status, JSON.stringify(record)],
      ...[key.businessKey ?? null, key.ownerId ?? null, key.threadId ?? null],
    );
  return oneRowChanged(changes);
}

/** What a fenced change does to the intent it found; `undefined`: nothing. */
export interface CallChange {
  readonly change: (found: OutboundCallRecord) => OutboundCallRecord | undefined;
  /** Whether it sends: refused after the tree's cancel. */
  readonly isSend: boolean;
  /** When the ended intent may be removed; none while it is pending. */
  readonly expiresAt?: number | null;
}

/** Changes the intent `attemptOwner` owns under the key (inside a fenced transaction); none recorded, or none made: nothing, `false`. */
export function changedCall(
  database: DatabaseSync,
  key: EffectKey,
  attemptOwner: string,
  { change, isSend, expiresAt = null }: CallChange,
): boolean {
  if (isSend) checkSqliteCancel(database, key);
  const found = recordFound(database, key, attemptOwner);
  if (found === undefined) return false;
  const changed = change(found);
  return changed !== undefined && writtenOver(database, key, { changed, found, expiresAt });
}
