import { markBusinessKeyWriter } from "../components/container/fenced-reach.js";
import type { StoreDescriptor } from "./execution-lease.repository.js";
import type { EffectKey } from "./fenced-effect.repository.js";
import { LeaseCheck } from "./execution-lease.repository.js";
import type { OutboundCallStatusQuery } from "./outbound-call-pages.js";
import type { Page } from "../app/page.js";
import type { OutboundCallLeaseState } from "./execution-audit-log.repository.js";
import type { RelianceRequest, UndoMarkAnswer, UndoMarkRequest } from "./effect-undo.js";
import type { CostCounter } from "./cost-ledger.repository.js";
import type {
  OutboundCallClaim,
  OutboundCallLease,
  OutboundCallFailure,
  OutboundCallIntent,
  OutboundCallRecord,
  OutboundCallReliance,
  OutboundCallSettling,
  OutboundCallState,
  PendingCallCost,
  StalePendingCalls,
} from "./outbound-call-record.js";

/**
 * Calls that leave the system (#505): before a step sends a request to another system (a payment
 * API, an email, a webhook), the framework records an **intent** — what is about to be sent, under
 * the step's idempotency key — in a fenced write; after the call it marks the intent completed with
 * the result, or failed with the error. An intent left pending (the process died before the answer)
 * is never sent again blindly: the component's `reconcile` asks the other system what happened.
 * Every intent is a record of a call that left the system (`app.outboundCallsOf`). Wiki →
 * Several-instances.
 */

export { OutboundCallStatus } from "./outbound-call-status.js";

export {
  DEFAULT_OUTBOUND_CALL_PAGE,
  MAX_OUTBOUND_CALL_PAGE,
  type OutboundCallPage,
  type OutboundCallStatusQuery,
} from "./outbound-call-pages.js";
export type {
  OutboundCallAttempt,
  OutboundCallActor,
  OutboundCallClaim,
  OutboundCallLease,
  OutboundCallEnding,
  OutboundCallFailure,
  OutboundCallCost,
  OutboundCallIntent,
  OutboundCallRecord,
  OutboundCallReliance,
  OutboundCallSettledAs,
  OutboundCallSettlement,
  OutboundCallSettling,
  OutboundCallState,
  OutboundCallStep,
  PendingCallCost,
  StalePendingCalls,
} from "./outbound-call-record.js";

/**
 * Infrastructure (#505): the intents of calls that leave the system, one per key. Every write and
 * the lookup by key are **fenced** like a fenced effect (#500) — in one transaction, the lease the
 * key names (its epoch, held, not expired) and the scope's high-water mark are checked first, so a
 * zombie can neither read, record nor complete an intent: `ExecutionError.Fenced`, a hand-over.
 * Listed only in `@Application({ providers })`; the built-in default is in memory
 * (`InMemoryOutboundCallRepository`), `SqliteOutboundCallRepository` keeps them in the application's
 * SQLite file. A store reads the leases of the lease store of its database, so the two are listed
 * together.
 */
export abstract class OutboundCallRepository {
  /**
   * Where the store's rows live and how it checks the lease against its write (#526, #825): its
   * `backend` must be the application's lease store's — its write and the lease check are one
   * transaction (a unit runner holds its lease in the lease store of that backend). `backend`
   * undefined: undeclared, which fails assembly (`[application.store-backend-undeclared]`) unless the
   * store opts out with `leaseCheck: LeaseCheck.WithoutDoubleChargeProtection`, which names what is lost.
   */
  static readonly store: StoreDescriptor = { backend: undefined, leaseCheck: LeaseCheck.Atomic };

  /** Whether the store answers (#300): one fast round trip. */
  abstract ping(): Promise<void>;

  /**
   * The intent of `key`, if one was recorded — fenced: a stale token is refused before the read. A step's is found by its
   * tenant, idempotency key and name, whatever lease wrote it (#1868, `stepIdentityOf`): an undo begun under a child's lease
   * is found under its root's. Of several rows, `callOfStep` says which.
   */
  abstract findByKey(key: EffectKey): Promise<OutboundCallRecord | undefined>;

  /**
   * The intent of `key` the attempt of `attemptOwner` owns, or none — fenced as `findByKey` (#1868). A step may have more than
   * one row: what ends an attempt reads the row it writes, never the one that decides for the step. A method of its own, so that
   * no store and no wrapper of one can leave the owner out unnoticed.
   */
  abstract findByKeyAndAttemptOwner(
    key: EffectKey,
    attemptOwner: string,
  ): Promise<OutboundCallRecord | undefined>;

  /**
   * Records `intent` `Pending` under `key` — fenced; `false` when the key has one already, under any lease. The look and the
   * write are one atomic step per `stepIdentityOf(key)` (#1868): of two leases recording one step's call at the same moment
   * exactly one does, so a step's call never has two unanswered reservations. A unique index over the lease scope does not
   * give that: a store without a file-wide write lock takes one for the step, before its read's snapshot.
   */
  abstract saveIfAbsent(key: EffectKey, intent: OutboundCallIntent): Promise<boolean>;

  /**
   * The intent goes `Pending` at `claim` — the next attempt, its new owner, and the `timeout`, `ttl`, `request` and `cost` it is
   * made with (a resend after `notSent()` or a failure) — only while it is still as `expected`: its status, attempt and
   * attempt owner as the caller read them. A compare-and-set in the fenced transaction, the
   * caller's lease checked first; `false` when another call moved it first (or it is gone), and when it is marked for its undo
   * (#1621, `undoState`): the caller must not send.
   */
  abstract markPending(
    key: EffectKey,
    expected: OutboundCallState,
    claim: OutboundCallClaim,
  ): Promise<boolean>;

  /**
   * The intent is `Completed` with `result` (its JSON) — fenced, and only while `attemptOwner` still
   * owns its attempt (a compare-and-set): `false` when a newer attempt took it over, nothing changed.
   * `expiresAt` is when the ended intent may be removed (`deleteExpired`); `null`: never
   * (`Ttl.Forever`). A pending intent has none.
   */
  abstract markCompleted(
    key: EffectKey,
    attemptOwner: string,
    result: string,
    expiresAt: Date | null,
  ): Promise<boolean>;

  /** The intent is `Failed` with `failure` — fenced, and only while `attemptOwner` owns it; `expiresAt` as `markCompleted`. */
  abstract markFailed(
    key: EffectKey,
    attemptOwner: string,
    failure: OutboundCallFailure,
    expiresAt: Date | null,
  ): Promise<boolean>;

  /**
   * The undo of the call under the business key of `key` is about to run (#1621): marks it, in one fenced transaction with the
   * look at who made it and who relies on it, by the rules of `undoMarkOn` — which says what to answer and what to write. A cancel
   * never refuses it. The mark changes nothing else of the record, no other write changes the mark, and it is never taken back.
   */
  abstract markUndoBegun(key: EffectKey, request: UndoMarkRequest): Promise<UndoMarkAnswer>;

  /**
   * The execution of `key`'s step (`reliantOf`) is about to be given the call another one made (#1621): notes that it relies on
   * it, in one fenced transaction with the look at the mark, by the rules of `relianceOn`, and gives the record that transaction
   * saw. A cancel never refuses it: nothing is sent. The note is stored when this resolves.
   */
  abstract relyOn(key: EffectKey, request: RelianceRequest): Promise<OutboundCallReliance>;

  /**
   * The tenant's call sent with `idempotencyKey` (`OutboundCallRecord.idempotencyKey`), whatever its
   * lease: what an operator reads before settling it. Of several rows (a step's calls of a version up to 0.1.3, one for
   * each lease), the pending one, else the last. `undefined` for none, another tenant's, or one
   * whose data was erased.
   */
  abstract findByTenantIdAndIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OutboundCallRecord | undefined>;

  /**
   * Ends a call outside its lease: an operator settles one of unknown outcome, or the answer of its own
   * attempt arrives after that. A compare-and-set in one transaction, no lease checked and none changed:
   * only while the call is as `expected` — its status, attempt, attempt owner and what an operator had
   * said of it — and the very row that is so is written. `false`, nothing changed, when it moved, is gone, or its data was erased. So of a
   * settlement, a reconciliation, a new attempt and another settlement exactly one wins.
   */
  abstract settle(settling: OutboundCallSettling): Promise<boolean>;

  /**
   * The `Pending` calls of every tenant whose current attempt started before `before` (one recorded
   * without that time: that was recorded before it), an erased one left out: how many, and the oldest.
   */
  abstract pendingSince(before: Date): Promise<StalePendingCalls>;

  /**
   * Every `Pending`, not erased call of every tenant whose `cost.counters` holds at least one of
   * `counters` (identity: `counterKeyOf` — `budget`, `scope`, `key`, `period`). Each call once;
   * a call without `cost` is never listed; empty `counters` returns an empty list.
   */
  abstract findAllPendingByCounters(
    counters: readonly CostCounter[],
  ): Promise<readonly PendingCallCost[]>;

  /** Every call of one tree of a tenant, in the order recorded. */
  abstract findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly OutboundCallRecord[]>;

  /**
   * A page of a tenant's calls in `status` (#825), in the store's record order (`Pending`: what waits
   * for reconciliation): at most `limit`, those after the cursor `after` (none → from the first), and
   * `next` — the cursor of the page's last call — when more may follow. Keyset paging on an immutable
   * order of the store's own, never an offset: a call in `status` for the whole read is listed
   * exactly once, whatever is recorded or leaves the status between pages; none is listed twice.
   * `after` is the store's own opaque text, given back as it was handed out.
   */
  abstract findAllByTenantIdAndStatus(
    query: OutboundCallStatusQuery,
  ): Promise<Page<OutboundCallRecord>>;

  /**
   * Removes the `Completed` and `Failed` intents whose `expiresAt` has come (`<= now`, the recovery
   * sweep, on the `Clock`); never a `Pending` one, nor one with no expiry (`Ttl.Forever`). The
   * number removed. An intent claimed for a new attempt has no expiry again until it ends. One marked for its undo (#1621,
   * `undoState`) is kept for good: its request is emptied, its result and its failure's message go, its expiry is `null`; it
   * counts as removed.
   */
  abstract deleteExpired(now: Date): Promise<number>;

  /**
   * The state of `lease` — `(tenantId, leaseExecutionId)` at `token` (#508) —, in one atomic step:
   * `Live` — held at `token`, not expired: a pending attempt written under it on another instance is
   * in flight (its holder releases the lease only once its attempts settled, or stops renewing it
   * past their `attemptTimeout`, and never yields it under one); `Ended` — released, or its token
   * moved on: its owner is gone; `LeaseClosed` — expired at `token`, and closed by this check: released
   * at `token`, so its holder can neither renew it nor write under it again (what it sends late is
   * fenced) — marked closed by a check, not by its holder, so the next take of its tree is a takeover
   * from that holder at that token (`takenOverFrom`). A late renewal and this check never
   * both win: the lease is renewed and `Live`, or `LeaseClosed` and not renewable.
   */
  abstract leaseStateOf(lease: OutboundCallLease): Promise<OutboundCallLeaseState>;
}

// #825: a component that reaches the store itself writes under business keys as OutboundCalls does
markBusinessKeyWriter(OutboundCallRepository);
