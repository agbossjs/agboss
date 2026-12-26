import { tellOfWork } from "./fenced-work-time.js";
import { invalidEffectName, unissuedKey } from "./idempotency-errors.js";
import { markBusinessKeyWriter } from "../components/container/fenced-reach.js";
import { cancelMet, fencedErrorOf } from "../app/handed-over.js";
import { currentFrame, type FrameSpec } from "../flow/context/frame.js";
import { givenInStep, writerOfJoined } from "./fenced-effect-writer.js";
import { nodeEventOf } from "../flow/observers/execution-event.js";
import { IdempotencyRunEventOutcome } from "./execution-audit-log.repository.js";
import type { EffectKey, FencedEffectOrigin } from "./effect-key.js";
import { LeaseCheck, type StoreDescriptor } from "./execution-lease.repository.js";
import { isIssuedKey, keyProblemOf, UNISSUED_KEY } from "./issued-keys.js";
import {
  businessKeyErrorOf,
  effectKeyIdentityOf,
  fingerprintErrorOf,
  isEffectName,
} from "./fenced-effect-key.js";
import { resultTooLarge } from "./idempotency-errors.js";
import type {
  EffectReliance,
  RelianceRequest,
  UndoMarkAnswer,
  UndoMarkRequest,
} from "./effect-undo.js";
import { kilobytes, type Bytes } from "../units/index.js";

/**
 * The fenced effect (#500): one protected write of a step, made exactly once per step on the
 * store's own database — a durable singleflight on the step's idempotency key. In one transaction
 * with the write: the lease the step runs under is checked (`ExecutionError.Fenced` when it is no
 * longer the current one), then the scope's high-water mark (`token < highest` refused before any
 * key is looked up, so a zombie never reads the new holder's result), then the key — found, the
 * stored result comes back and the write does not run again. Wiki → Several-instances.
 */

/** The values JSON keeps as they are. */
export type JsonPrimitive = string | number | boolean | null;

/**
 * `T` as a fenced effect stores it — `JSON.stringify`, then `JSON.parse` on a replay: text,
 * numbers, booleans, `null`, arrays and objects of them (an interface, a DTO class, optional
 * fields); a function, `undefined`, a `Date` or a `Map` is `never`, so a write returning one does
 * not compile.
 */
export type JsonValue<T> = T extends JsonPrimitive
  ? T
  : T extends (...args: never[]) => unknown
    ? never
    : T extends object
      ? { readonly [K in keyof T]: JsonValue<T[K]> }
      : never;

/** How a call got its result. */
export enum IdempotencyRunStatus {
  /** The write ran now, and its result was stored with it. */
  Ran = "ran",
  /** The key was written before (a step run again): the stored result, the write not run. */
  Replayed = "replayed",
  /** A call on the same key of this instance was in flight: its result (or its error). */
  Joined = "joined",
}

/** What a call gives: how it got the result, the result, the token it was first written under. */
export interface IdempotencyRunOutcome<TResult> {
  readonly status: IdempotencyRunStatus;
  readonly result: TResult;
  /** The token the result was first written under (a replay on a newer lease: the older one). */
  readonly token: number;
  /** A business key's replay of what another step or execution wrote (#508), or a call that joined that one: that step. */
  readonly replayedFrom?: FencedEffectOrigin;
  /**
   * A business key's replay of a row that does not say which step wrote it (#1621): it may be another execution's, so the
   * framework never undoes it on its own.
   */
  readonly isWriterUnknown?: true;
}

/**
 * The protected write: business rows written through the store's ambient transaction
 * (`requireTransaction()` of its connection, #1317c), then its result (plain JSON). It is handed no
 * transaction. A store may run it more than once within one call (#730: MongoDB's driver runs an
 * aborted attempt again on a transient transaction error), keeping only the last attempt's writes:
 * it writes only through the ambient transaction and does nothing else — no call to another system,
 * nothing sent or counted outside.
 */
export type FencedEffectWork<TResult> = () =>
  (TResult & JsonValue<TResult>) | Promise<TResult & JsonValue<TResult>>;

/** The calls in flight of each store instance, by their full key: the in-process join. */
const inFlight = new WeakMap<object, Map<string, Leader>>();

/** The call others on its key join, and the step that makes it. */
interface Leader {
  readonly key: EffectKey;
  readonly outcome: Promise<IdempotencyRunOutcome<unknown>>;
}

/**
 * The calls one leader is joined by: the same scope, identity and token — and the same fingerprint
 * (#508), so a call with other parameters under a business key never gets another call's result: it
 * reaches the transaction, which refuses it (`IdempotencyError.KeyConflict`). No fingerprint is
 * `null` and every text, `""` too, is itself (#574): as `replayedFromOf` tells them apart.
 */
const joinKeyOf = (key: EffectKey): string =>
  JSON.stringify([key.scopeKey, effectKeyIdentityOf(key), key.token, key.fingerprint ?? null]);

/**
 * Infrastructure (#500): one protected write per key, inside the store's own transaction — the
 * business rows of the write live in the same database, so an application defines no fencing or
 * idempotency tables of its own. Listed only in `@Application({ providers })`; the built-in default
 * is in memory (`InMemoryFencedEffectRepository`), `SqliteFencedEffectRepository` shares the
 * application's SQLite file. A store reads the leases of the lease store on its own database, so
 * the application lists the two together.
 */
export abstract class FencedEffectRepository {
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
   * The write and its result in one transaction with the fencing checks; the stored result on a
   * repeat. A refused lease or a lower token → `ExecutionError.Fenced` (a hand-over: nothing
   * written, no result); `work` throws → everything rolled back and the error rethrown as it is —
   * the next call runs it again. `work` may run more than once within one call (an aborted attempt
   * run again, as on MongoDB, #730): only the last attempt's writes are kept. Concurrent calls on one key of this instance share the first's
   * outcome (`Joined`); across instances the transaction serializes them (`Replayed`).
   */
  runOnce<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    // #825: no key at all from JavaScript is refused as one effectKeyOf did not make, not a throw
    const given: unknown = key;
    if (typeof given !== "object" || given === null)
      return Promise.reject(unissuedKey(UNISSUED_KEY));
    // the name first, as every store checks it at its entry (#508, #526 AC7)
    if (!isEffectName(key.name)) return Promise.reject(invalidEffectName(key.name.length));
    // the business key's text (#538): its own error, naming the rule, never the key
    const invalidKey = businessKeyErrorOf(key);
    if (invalidKey !== undefined) return Promise.reject(invalidKey);
    // #825: a fenced effect under a business key says what it does, or says on purpose it does not
    const unfingerprinted = fingerprintErrorOf(key);
    if (unfingerprinted !== undefined) return Promise.reject(unfingerprinted);
    // #825: a key effectKeyOf made — a copy or a hand-built object from JavaScript is refused
    if (!isIssuedKey(key)) return Promise.reject(unissuedKey(UNISSUED_KEY));
    const problem = keyProblemOf(key);
    if (problem !== undefined)
      return Promise.reject(unissuedKey(`not a fenced effect key: ${problem}`));
    const frame = currentFrame();
    const call = givenInStep(key, frame, {
      run: () => this.#call(key, work),
      // the record is the key's own: its result is of the work's type
      relyOn: (request) =>
        this.relyOn(key, request) as Promise<EffectReliance<IdempotencyRunOutcome<TResult>>>,
    });
    return observedCall(key, frame, call);
  }

  /** The call itself: the leader's transaction, or the outcome of the leader on its key. */
  #call<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    const calls = inFlight.get(this) ?? new Map<string, Leader>();
    inFlight.set(this, calls);
    const joinKey = joinKeyOf(key);
    const leader = calls.get(joinKey);
    // a follower's result is the leader's, of the same key and so of the same work's type
    if (leader !== undefined)
      return leader.outcome.then((outcome) => joinedOutcome(outcome, leader.key, key)) as Promise<
        IdempotencyRunOutcome<TResult>
      >;
    const call = this.runInTransaction(key, work)
      .catch((error: unknown) => {
        // before a follower gets the same error: its own work never ran (#1878)
        tellOfWork(error, work);
        throw error;
      })
      .finally(() => {
        calls.delete(joinKey);
      });
    calls.set(joinKey, { key, outcome: call });
    return call;
  }

  /**
   * One transaction, in this order: the lease (the stored lease's `token !== key.token`, released, expired →
   * fenced), the mark (`token < highest` → fenced, else `highest = max(highest, token)`), the key
   * (found → `Replayed`, `work` not called), the write (`work`, then the result stored with its
   * token and the `Clock`'s time → `Ran`). Rolled back as a whole when anything throws.
   */
  protected abstract runInTransaction<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>>;

  /**
   * The undo of the effect under the business key of `key` is about to run (#1621): marks its record, in one fenced transaction
   * with the look at who made it and who relies on it, by the rules of `undoMarkOn` — which says what to answer and what to write.
   * A cancel never refuses it. The mark is never taken back.
   */
  abstract markUndoBegun(key: EffectKey, request: UndoMarkRequest): Promise<UndoMarkAnswer>;

  /**
   * The execution of `key`'s step (`reliantOf`) is about to be given what another one wrote (#1621): notes that it relies on it, in
   * one fenced transaction with the look at the mark, by the rules of `relianceOn`, and gives what that transaction saw — a
   * replay's outcome. A cancel never refuses it. The note is stored when this resolves.
   */
  abstract relyOn(
    key: EffectKey,
    request: RelianceRequest,
  ): Promise<EffectReliance<IdempotencyRunOutcome<unknown>>>;

  /**
   * Removes the results and marks whose `expires_at` has come (`<= now`, the recovery sweep, on the
   * `Clock`): a row with no expiry (`Ttl.Forever`, `NULL`) is never removed. The number of rows
   * removed. A scope's mark keeps the latest expiry of every key written under it, `NULL` first, so
   * a short ttl never removes the mark a longer one still relies on. A result marked for its undo (#1621, `undoState`) is kept
   * for good: its text is emptied (`""`), its expiry `NULL`; it counts as removed.
   */
  abstract deleteExpired(now: Date): Promise<number>;

  /**
   * The result as stored: its JSON, within `maxResultSize` (UTF-8 bytes) — else
   * `IdempotencyError.ResultTooLarge`, thrown inside the transaction so it rolls back.
   */
  protected storedResultOf(key: EffectKey, result: unknown): string {
    const text = JSON.stringify(result);
    // Stryker disable next-line StringLiteral: `Buffer.byteLength` counts UTF-8 for an empty encoding as for "utf8"
    const size = Buffer.byteLength(text, "utf8");
    const maxResultSize = key.maxResultSize ?? DEFAULT_RESULT_SIZE;
    if (size > maxResultSize)
      throw resultTooLarge({ effect: key.name, size: size as Bytes, maxResultSize });
    return text;
  }
}

/** The largest stored result when a call names none: 64 KB — a receipt, not a document. */
export const DEFAULT_RESULT_SIZE: Bytes = kilobytes(64);

// #825: a component that reaches any fenced-effect store can write under a business key
markBusinessKeyWriter(FencedEffectRepository);

/** How the audit log names each outcome of a call. */
const LOGGED_OUTCOME: Readonly<Record<IdempotencyRunStatus, IdempotencyRunEventOutcome>> = {
  [IdempotencyRunStatus.Ran]: IdempotencyRunEventOutcome.Ran,
  [IdempotencyRunStatus.Replayed]: IdempotencyRunEventOutcome.Replayed,
  [IdempotencyRunStatus.Joined]: IdempotencyRunEventOutcome.Joined,
};

/**
 * The call, told to the lease the step runs under (#501): how it went — ran, replayed, joined, or
 * refused (`ExecutionError.Fenced`) — as a row of the audit log and `onIdempotencyRun`, never its
 * result; a failure of the write itself is no outcome. Nothing outside a step or under a lease that
 * does not record (a unit runner's).
 */
function observedCall<TResult>(
  key: EffectKey,
  frame: FrameSpec | undefined,
  call: Promise<IdempotencyRunOutcome<TResult>>,
): Promise<IdempotencyRunOutcome<TResult>> {
  if (frame === undefined) return call;
  const lease = frame.execution.lease;
  if (lease?.recordIdempotencyRun === undefined) return call;
  const record = lease.recordIdempotencyRun.bind(lease);
  const { name, scopeKey, token } = key;
  const report = (outcome: IdempotencyRunEventOutcome, tokens: object): void => {
    record({
      event: nodeEventOf(frame),
      name,
      scopeKey,
      token,
      outcome,
      ...tokens,
    });
  };
  return call.then(
    (outcome) => {
      const { replayedFrom } = outcome;
      report(LOGGED_OUTCOME[outcome.status], {
        writtenToken: outcome.token,
        ...(replayedFrom === undefined ? {} : { replayedFrom }),
      });
      return outcome;
    },
    (error: unknown) => {
      const fenced = fencedErrorOf(error);
      if (fenced !== undefined)
        report(IdempotencyRunEventOutcome.Refused, { observedToken: fenced.observedToken });
      // #909: told first, then the holder stops the tree as cancelled — not a hand-over
      cancelMet(error, lease, () => {
        report(IdempotencyRunEventOutcome.Cancelled, {});
      });
      throw error;
    },
  );
}

/** A follower's outcome: the leader's, a copy of its result, and who wrote it as the follower sees it. */
const joinedOutcome = (
  outcome: IdempotencyRunOutcome<unknown>,
  leader: EffectKey,
  follower: EffectKey,
): IdempotencyRunOutcome<unknown> => ({
  status: IdempotencyRunStatus.Joined,
  result: structuredClone(outcome.result),
  token: outcome.token,
  ...writerOfJoined(follower, leader, outcome),
});

export type {
  EffectKey,
  EffectKeyFields,
  FencedEffectOrigin,
  OutboundCallKey,
} from "./effect-key.js";
export {
  effectKeyOf,
  type BusinessKeyOptions,
  type EffectKeyOptions,
  type FingerprintedKeyOptions,
  type FingerprintKeys,
  type UnfingerprintedKeyOptions,
  type OutboundCallKeyOptions,
} from "./fenced-effect-key.js";
