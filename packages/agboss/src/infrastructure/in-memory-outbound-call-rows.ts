import { EffectErasedError } from "../core/erasure-errors.js";
import type { EffectKey } from "./fenced-effect.repository.js";
import { previousIdentityOf } from "./fenced-effect-key.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import type { OutboundCallRecord } from "./outbound-call-record.js";
import { nextPlaceIn } from "./outbound-call-pages.js";
import { callOfStep, stepIdentityOf } from "./step-rows.js";

/** The rows of the in-memory outbound calls: which one a key has, and what an erasure leaves of one. */

/**
 * The row of the key's intent: its own — or, after a rotation of the idempotency secret, the one
 * written under the previous digest of its business key; a new intent is written under the key's.
 */
export function callRowOf(database: InMemoryDatabase, key: EffectKey): string {
  const row = stepIdentityOf(key);
  const previous = previousIdentityOf(key);
  if (previous === undefined || database.outboundCalls.has(row)) return row;
  const earlier = stepIdentityOf(previous);
  return database.outboundCalls.has(earlier) ? earlier : row;
}

/** An erased intent (#1471) keeps its mark and no payload: any use of its key is refused, before any comparison. */
export function assertCallNotErased(database: InMemoryDatabase, row: string): void {
  if (database.outboundCallScopes.get(row)?.isErased === true) throw new EffectErasedError();
}

/** The key's row and its intent; with `attemptOwner`, the one that attempt owns. An erased one is refused. */
export function foundFor(
  database: InMemoryDatabase,
  key: EffectKey,
  attemptOwner?: string,
): { readonly row: string; readonly found: OutboundCallRecord | undefined } {
  const row = callRowOf(database, key);
  assertCallNotErased(database, row);
  const kept = database.outboundCalls.get(row);
  return { row, found: callOfStep(key, kept === undefined ? [] : [kept], attemptOwner) };
}

/** Every call of one tree of a tenant, in the order recorded, as copies. */
export const callsOfTree = (
  database: InMemoryDatabase,
  tenantId: string,
  rootExecutionId: string,
): readonly OutboundCallRecord[] =>
  [...database.outboundCalls.values()]
    .filter((row) => row.tenantId === tenantId && row.rootExecutionId === rootExecutionId)
    .map((row) => structuredClone(row));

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

/** Whether a call's payload was emptied so only its undo mark remains (#1621). */
export const isCallEmptied = (record: OutboundCallRecord): boolean =>
  record.request === "" &&
  record.result === undefined &&
  (record.failure === undefined || record.failure.message === "") &&
  record.settlement?.actor === undefined &&
  record.settlement?.reason === undefined;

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
/** Writes what `change` makes of the key's intent, under the key's lease and token; none recorded, or none made: nothing, `false`. */
export function changedIn(
  database: InMemoryDatabase,
  key: EffectKey,
  change: (found: OutboundCallRecord) => OutboundCallRecord | undefined,
  expiresAt: number | null | undefined,
): boolean {
  const { row, found } = foundFor(database, key);
  const changed = found === undefined ? undefined : change(found);
  if (changed === undefined) return false;
  const owner = { token: key.token, leaseExecutionId: key.leaseExecutionId };
  database.outboundCalls.set(row, { ...changed, ...owner });
  // an ended intent has an expiry (`null`: never); a claimed one — pending again — none
  if (expiresAt === undefined) database.outboundCallExpiries.delete(row);
  else database.outboundCallExpiries.set(row, expiresAt);
  return true;
}
