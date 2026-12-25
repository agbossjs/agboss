import type { EffectKey } from "./effect-key.js";
import type { OutboundCallRecord } from "./outbound-call-record.js";
import { OutboundCallStatus } from "./outbound-call-status.js";
import { effectKeyIdentityOf } from "./fenced-effect-key.js";

/**
 * Whose row a key's is, whatever lease wrote it (#1868, exported for stores outside the core): a step's by its tenant, the
 * step's idempotency key — it begins with the execution that owns the step — and the name; a business key's as
 * `effectKeyIdentityOf`. One step is run under more than one lease: a queued child's instance begins an undo under the
 * child's, the root's holder ends it under the root's. A store looks a row up by this, and lets one row of it be made at a
 * time; the row still keeps the `scopeKey` it was written under.
 */
export const stepIdentityOf = (key: EffectKey): string =>
  key.businessKey === undefined
    ? ["step", key.tenantId, key.idempotencyKey, key.name].join("\u0000")
    : effectKeyIdentityOf(key);

/**
 * Which row says what became of a step's call (#1868). One step has one row, but up to 0.1.3 each lease the step ran under
 * wrote its own, so a store may hold several: an answered one decides, the first recorded when two of them differ; then one
 * still pending; one that failed for certain only when no other is left.
 */

/** The place of `record` among the rows of its step: the lowest decides. */
function rankOf(key: EffectKey, record: OutboundCallRecord): number {
  if (record.status === OutboundCallStatus.Completed) return 0;
  if (record.status === OutboundCallStatus.Failed) return 3;
  // the caller's own attempt before one another lease left
  return record.leaseExecutionId === key.leaseExecutionId && record.token === key.token ? 1 : 2;
}

/**
 * The row of `key`'s step among `rows`, given in the order recorded: the one `attemptOwner` owns, when one is asked for;
 * else the one that decides, with the other attempts still pending named (`otherAttempts`). Exported for stores outside the
 * core.
 */
export function callOfStep<TRow extends OutboundCallRecord>(
  key: EffectKey,
  rows: readonly TRow[],
  attemptOwner?: string,
): TRow | undefined {
  if (attemptOwner !== undefined) return rows.find((row) => row.attemptOwner === attemptOwner);
  // a stable sort: of two alike, the first recorded
  const [found, ...others] = [...rows].sort((a, b) => rankOf(key, a) - rankOf(key, b));
  if (found?.status !== OutboundCallStatus.Pending) return found;
  const pending = others.filter((row) => row.status === OutboundCallStatus.Pending);
  if (pending.length === 0) return found;
  const otherAttempts = pending.map(
    ({ tenantId, leaseExecutionId, token, attemptOwner: owner }) => ({
      ...{ tenantId, leaseExecutionId, token },
      attemptOwner: owner,
    }),
  );
  return { ...found, otherAttempts };
}
