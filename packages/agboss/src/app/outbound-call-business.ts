import { issuedKey } from "../infrastructure/issued-keys.js";
import { fingerprintsOf, isKeyFingerprint } from "../infrastructure/fenced-effect-key.js";
import { OutboundCallLeaseState } from "../infrastructure/execution-audit-log.repository.js";
import type {
  EffectKey,
  EffectKeyFields,
  FencedEffectOrigin,
  OutboundCallKey,
} from "../infrastructure/fenced-effect.repository.js";
import type { OutboundCallAttempt } from "../infrastructure/outbound-call-record.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
  type OutboundCallState,
} from "../infrastructure/outbound-call.repository.js";
import { makerOfAttempt } from "../infrastructure/attempt-owner.js";
import { isSameVisit } from "../infrastructure/effect-undo.js";
import type { CallRun } from "./outbound-call-parts.js";
import { businessKeyConflict } from "../infrastructure/idempotency-errors.js";
import { inFlightError } from "./outbound-call-errors.js";

/**
 * A call that leaves the system under a business key (#508): one call per tenant, name and business
 * key — the second charge of `order:42` from another tool call, visit, execution or thread finds
 * the first. Its fingerprint is its request's unless the key names one; another fingerprint is a
 * conflict, never a replay; a pending call a live holder owns is in flight, never reconciled here.
 */

/**
 * The key with its fingerprint (#825): the request's — under the application's idempotency key, and
 * its previous one during a rotation — when a business key names none (`Idempotency.sendOnce` refuses
 * `withoutFingerprint` before: a call's request is always its fingerprint).
 */
export function keyedByRequest(key: EffectKey | OutboundCallKey, request: unknown): EffectKey {
  if (key.businessKey === undefined || key.fingerprint !== undefined) return key as EffectKey;
  const fields: EffectKeyFields = key;
  return issuedKey({ ...fields, ...fingerprintsOf(request, key.name) }) as EffectKey;
}

/**
 * Checks a found intent (#505, #508): under a business key another fingerprint is
 * `IdempotencyError.KeyConflict`; for any key, a pending attempt whose owner lives is
 * `OutboundCallError.InFlight` — never reconciled or resent; of an undo it is `Live`, and the undo waits for
 * it (#1868). Its owner is its `attemptOwner`: alive when this instance is sending under it now, and while
 * the lease that wrote it is live on another instance (released only once its attempts settled,
 * never yielded under one); one expired is closed by the check (`leaseStateOf`: `LeaseClosed`, what
 * the caller tells), so its holder writes nothing under it again, and the attempt is reconciled here.
 * The lease this step runs under is this instance's: an attempt it wrote whose owner is not sending
 * here has ended. One that ended is reconciled by whoever wins the compare-and-set.
 */
export async function checkedCall<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
): Promise<OutboundCallLeaseState | undefined> {
  const { key, options } = run;
  // #825: the current idempotency key's fingerprint, or the previous one's during a rotation
  if (key.businessKey !== undefined && !isKeyFingerprint(key, found.fingerprint))
    throw businessKeyConflict({ effect: key.name, businessKeyHash: key.businessKeyHash });
  if (found.status !== OutboundCallStatus.Pending) return undefined;
  // more than one only for a step whose leases each left a row (#1868): one that lives is enough
  const attempts: readonly OutboundCallAttempt[] = [found, ...(found.otherAttempts ?? [])];
  let isLive = attempts.some(({ attemptOwner }) => run.parts.owners.has(attemptOwner));
  const states: (OutboundCallLeaseState | undefined)[] = [];
  if (!isLive) for (const attempt of attempts) states.push(await stateOfOther(run, attempt));
  isLive ||= states.includes(OutboundCallLeaseState.Live);
  if (!isLive) return states[0];
  // whoever sends an undo's call is settling that very undo: this one waits, it did not fail (#1868)
  if (key.isCompensation === true) return OutboundCallLeaseState.Live;
  throw inFlightError({ ...options, call: key.name });
}

/** The state of the lease another holder made `attempt` under; none for this step's own lease. */
async function stateOfOther<TRequest, TResult>(
  { key, parts }: CallRun<TRequest, TResult>,
  { tenantId, leaseExecutionId, token }: OutboundCallAttempt,
): Promise<OutboundCallLeaseState | undefined> {
  // the caller holds this lease's current token: an older one of it is ended whatever its token
  if (leaseExecutionId === key.leaseExecutionId) return undefined;
  return parts.repository.leaseStateOf({ tenantId, leaseExecutionId, token });
}

/**
 * The step a replayed call was made by, when it is another step or execution (#508): the one that made its last attempt, which is
 * not always the one that recorded it (#1621); none when the record does not say.
 */
export function replayedFromOf(
  key: EffectKey,
  found: OutboundCallRecord,
): FencedEffectOrigin | undefined {
  // Stryker disable next-line StringLiteral: makerOfAttempt(...).step never reads its readerId argument
  const origin = makerOfAttempt(found, "").step;
  const isSame =
    origin === undefined ||
    (key.origin?.executionId === origin.executionId && isSameVisit(key.origin, origin));
  return isSame ? undefined : origin;
}

/** The state `markPending` expects of `found`: as it was read. */
export const stateOf = (found: OutboundCallRecord): OutboundCallState => ({
  status: found.status,
  attempt: found.attempt,
  attemptOwner: found.attemptOwner,
});
