import type {
  OutboundCallClaim,
  OutboundCallEnding,
  OutboundCallRecord,
  OutboundCallSettling,
  OutboundCallState,
} from "./outbound-call-record.js";
import { OutboundCallStatus } from "./outbound-call-status.js";

/**
 * How a store changes an intent (#505, #508, #658), as plain functions on its record — the
 * in-memory and SQLite stores apply them inside their fenced step; a store of SQL repeats them in
 * its `UPDATE … WHERE`. The status values are the enum of its own file, not of the store module (a
 * cycle at load).
 */

const PENDING = OutboundCallStatus.Pending;

/** Whether `found` is still as `expected`. */
export const isInState = (found: OutboundCallRecord, expected: OutboundCallState): boolean =>
  found.status === expected.status &&
  found.attempt === expected.attempt &&
  found.attemptOwner === expected.attemptOwner;

/**
 * `found` moved to `claim` — `Pending`, its new attempt started at `startedAt` (#658) — only while
 * it is still as `expected` and not marked for its undo (#1621); `undefined` otherwise.
 */
export const claimedOf = (
  found: OutboundCallRecord,
  expected: OutboundCallState,
  { cost, ...claim }: OutboundCallClaim,
  startedAt: Date,
): OutboundCallRecord | undefined => {
  if (!isInState(found, expected) || found.undoState !== undefined) return undefined;
  const { cost: before, ...record } = withoutEnd(found);
  // `null` is a value: the new attempt has no price (#1843)
  const price = cost === undefined ? before : cost;
  return {
    ...record,
    status: PENDING,
    ...claim,
    ...(price === undefined || price === null ? {} : { cost: price }),
    attemptStartedAt: startedAt.toISOString(),
  };
};

/** A record without its last ending (`result`, `failure`, `endedAt`, `settlement`): sent again, or ending now. */
export function withoutEnd(found: OutboundCallRecord): OutboundCallRecord {
  const record = { ...found };
  delete record.result;
  delete record.failure;
  delete record.endedAt;
  delete record.settlement;
  return record;
}

/** `found` ended as `ending` at `endedAt` — only while it is pending and `attemptOwner` owns it. */
export const endedOf = (
  found: OutboundCallRecord,
  attemptOwner: string,
  ending: OutboundCallEnding,
  endedAt: string,
): OutboundCallRecord | undefined =>
  found.attemptOwner === attemptOwner && found.status === PENDING
    ? { ...withoutEnd(found), ...ending, endedAt }
    : undefined;

/**
 * `found` ended as `settling` says, at `endedAt`, outside its lease: only while it is as its caller read
 * it — its status, attempt, attempt owner and what an operator had said of it. Its lease and token stay
 * those of its last write by a step; a settlement it has stays unless a new one is given.
 */
export const settledOf = (
  found: OutboundCallRecord,
  { expected, ending, settlement = found.settlement }: OutboundCallSettling,
  endedAt: string,
): OutboundCallRecord | undefined =>
  isInState(found, expected) && found.settlement?.outcome === expected.settledAs
    ? {
        ...withoutEnd(found),
        ...ending,
        endedAt,
        ...(settlement === undefined ? {} : { settlement }),
      }
    : undefined;

/** When `call`'s current attempt started, for how long it has been pending; one written without: when it was recorded. */
export const pendingFrom = (call: OutboundCallRecord): string =>
  call.attemptStartedAt ?? call.recordedAt;
