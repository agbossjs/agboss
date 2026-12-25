import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { EffectKey } from "../effect-key.js";

/** The high-water mark of a lease scope (#500), in `fenced_effect_marks`. */

/** `key`'s expiry as a column keeps it: the time in ms, `NULL` for none (`Ttl.Forever`). */
export const expiryOf = (key: Pick<EffectKey, "expiresAt">): number | null =>
  key.expiresAt?.getTime() ?? null;

/**
 * The scope's mark raised to the key's token, its expiry to the latest of every key's — `NULL`
 * (never) over any date, a later date over an earlier one, in portable SQL: SQLite has no
 * `GREATEST`, and a short ttl must never truncate the mark of a long one.
 */
const RAISE_MARK = `INSERT INTO fenced_effect_marks (scope_key, highest_token, stored_at, expires_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (scope_key) DO UPDATE SET
  highest_token = max(highest_token, excluded.highest_token), stored_at = excluded.stored_at,
  expires_at = CASE
    WHEN fenced_effect_marks.expires_at IS NULL OR excluded.expires_at IS NULL THEN NULL
    WHEN fenced_effect_marks.expires_at >= excluded.expires_at THEN fenced_effect_marks.expires_at
    ELSE excluded.expires_at END`;

/** Raises `key`'s scope mark at `now` (inside the caller's transaction): its token, its expiry. */
export function raiseSqliteMark(database: DatabaseSync, key: EffectKey, now: number): void {
  database.prepare(RAISE_MARK).run(key.scopeKey, key.token, now, expiryOf(key));
}

const LeaseRow = z.object({
  lease_epoch: z.number(),
  expires_at: z.number(),
  released: z.number(),
  holder_instance_id: z.string(),
});

/**
 * Whether the stored lease is the key's, live at `now`: not released, its epoch the key's token and — #1689 review — its
 * holder the key's when the key names one, so a token handed out again is never a pass for an old holder of it.
 */
export const isLeaseHeldBy = (
  lease: z.infer<typeof LeaseRow> | undefined,
  key: Pick<EffectKey, "token" | "holderInstanceId">,
  now: number,
): boolean =>
  lease?.released === 0 &&
  lease.lease_epoch === key.token &&
  (key.holderInstanceId === undefined || lease.holder_instance_id === key.holderInstanceId) &&
  lease.expires_at > now;

/** The lease row of `(tenantId, leaseExecutionId)` on the file, if any. */
export function sqliteLeaseOf(
  database: DatabaseSync,
  lease: Pick<EffectKey, "tenantId" | "leaseExecutionId">,
): z.infer<typeof LeaseRow> | undefined {
  const row = database
    .prepare(
      "SELECT lease_epoch, expires_at, released, holder_instance_id FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?",
    )
    .get(lease.tenantId, lease.leaseExecutionId);
  return row === undefined ? undefined : LeaseRow.parse(row);
}
