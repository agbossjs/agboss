import { EffectErasedError } from "../core/erasure-errors.js";
import type { EffectKey } from "./fenced-effect.repository.js";
import { effectKeyIdentityOf, previousIdentityOf } from "./fenced-effect-key.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import type { OutboundCallRecord } from "./outbound-call-record.js";
import { nextPlaceIn } from "./outbound-call-pages.js";

/** The rows of the in-memory outbound calls: which one a key has, and what an erasure leaves of one. */

/**
 * The row of the key's intent: its own — or, after a rotation of the idempotency secret, the one
 * written under the previous digest of its business key; a new intent is written under the key's.
 */
export function rowOf(database: InMemoryDatabase, key: EffectKey): string {
  const row = effectKeyIdentityOf(key);
  const previous = previousIdentityOf(key);
  if (previous === undefined || database.outboundCalls.has(row)) return row;
  const earlier = effectKeyIdentityOf(previous);
  return database.outboundCalls.has(earlier) ? earlier : row;
}

/** An erased intent (#1471) keeps its mark and no payload: any use of its key is refused, before any comparison. */
export function checkNotErased(database: InMemoryDatabase, row: string): void {
  if (database.outboundCallScopes.get(row)?.isErased === true) throw new EffectErasedError();
}

/** Writes the key's new intent as `row`. */
export function recordedIn(
  database: InMemoryDatabase,
  row: string,
  key: EffectKey,
  record: OutboundCallRecord,
): void {
  database.outboundCallScopes.set(row, {
    ...(key.ownerId === undefined ? {} : { ownerId: key.ownerId }),
    ...(key.threadId === undefined ? {} : { threadId: key.threadId }),
  });
  database.outboundCalls.set(row, structuredClone(record));
  // its place in the record order (#825): after every intent recorded before it, never reused
  database.outboundCallOrder.set(row, nextPlaceIn(database));
}

/** The erased record: no request, result, failure's text, nor who settled it and why; the outcome and its time stay. */
export function erasedCallOf(record: OutboundCallRecord): OutboundCallRecord {
  const copy = { ...record, request: "" };
  Reflect.deleteProperty(copy, "result");
  const { failure, settlement } = record;
  return {
    ...copy,
    ...(failure === undefined ? {} : { failure: { ...failure, message: "" } }),
    ...(settlement === undefined
      ? {}
      : { settlement: { outcome: settlement.outcome, settledAt: settlement.settledAt } }),
  };
}
