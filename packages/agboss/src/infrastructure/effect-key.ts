import type { Bytes } from "../units/index.js";

/**
 * The key of one protected write (#500, #505, #508, #825): what it is made of, and the two branded
 * kinds — an `EffectKey` any fenced effect or call takes, an `OutboundCallKey` only a call takes.
 */

/** What a key of one protected write is made of: the lease scope and token, the step, a name. */
export interface EffectKeyFields {
  /** `executionContext.fence.scopeKey`: the lease scope, the key of its high-water mark. */
  readonly scopeKey: string;
  readonly tenantId: string;
  /** The execution whose lease the step runs under (`executionContext.fence.leaseExecutionId`). */
  readonly leaseExecutionId: string;
  /** The lease's epoch the step holds (`executionContext.fence.token`). */
  readonly token: number;
  /**
   * The instance that holds the lease at `token` (#1689 review): a fencing store refuses the key when the lease row names
   * another holder, so a token handed out again is never a pass for an old holder of it. None: the token alone decides.
   */
  readonly holderInstanceId?: string;
  /** The step's `executionContext.step.idempotencyKey`: the same when the step runs again. */
  readonly idempotencyKey: string;
  /** Which effect of the step: `"charge"`, `"notify-ledger"` — several in one step are apart. */
  readonly name: string;
  /**
   * A business identity (#508, `"order:42"`): the effect is then one per tenant, name and business
   * key — deduplicated across tool calls, visits, executions and threads — instead of one per step.
   * Fencing is the caller's lease as always. A key's text (#538, `KeyTextRule`): validated by
   * `effectKeyOf`, `Idempotency` and every store's entry (`IdempotencyError.InvalidKey`).
   */
  readonly businessKey?: string;
  /**
   * The same business key's digest under the application's previous idempotency secret (#1317d, a
   * rotation): a row stored before the rotation is found by it, so a call retried across the
   * rotation replays. Never written: new rows carry `businessKey`. None when no previous secret is named.
   */
  readonly previousBusinessKey?: string;
  /**
   * What the effect does, as a keyed digest (#825: an HMAC of canonical JSON under the application's
   * idempotency key): another one under the same business key is `IdempotencyError.KeyConflict`,
   * never a replay. Any text is a fingerprint, the empty one too (#574): `""` and none are two
   * requests — refused against each other, in flight or stored, so a store keeps `""` as `""`, never
   * as `NULL`. A store keeps this one only — never `previousFingerprint`.
   */
  readonly fingerprint?: string;
  /**
   * The same fingerprint under the application's previous idempotency key (#825, a rotation): a row
   * stored before the rotation is matched by it, so a call retried across the rotation replays. Never
   * stored; none when the application names no previous key.
   */
  readonly previousFingerprint?: string;
  /**
   * `withoutFingerprint: true` (#825): the business key says on purpose that it has no fingerprint —
   * any work under it replays the first. Absent otherwise.
   */
  readonly withoutFingerprint?: true;
  /**
   * When the rows the key writes — its result, the scope's mark — may be removed: `now + ttl` of the
   * call (`Idempotency.runOnce` / `sendOnce`, on the framework's `Clock`), or `null` for `Ttl.Forever`
   * (kept for good). A store keeps it as the row's `expires_at`; the scope's mark keeps the latest of
   * every key's, `null` winning over any date (a short ttl never truncates a long one). A key made
   * by `effectKeyOf` has `null` until the caller says another.
   */
  readonly expiresAt: Date | null;
  /** The largest result the effect may store, in UTF-8 bytes of its JSON: the store's check (default 64 KB). */
  readonly maxResultSize?: Bytes;
  /** The step that made the key: what a replay from another step or execution names. */
  readonly origin?: FencedEffectOrigin;
  /**
   * The business key's handle (#508): 12 hex characters of its HMAC-SHA256 under the execution's PII
   * key — what an error shows instead of the key, to match it with the caller's own log. None where
   * no key is available (a key made by hand, outside an execution): an error then shows none.
   */
  readonly businessKeyHash?: string;
  /**
   * The tree whose cancel fences the key (#909): `executionContext.root.executionId`, set by
   * `effectKeyOf`. Absent means `leaseExecutionId` (a root's own lease). Read by a store only
   * through `cancelTreeOf`.
   */
  readonly rootExecutionId?: string;
  /** The owner and the thread of the execution (#1471): what an erasure selects the key's rows by. */
  readonly ownerId?: string;
  readonly threadId?: string;
  /**
   * Set by `effectKeyOf` for a step of an automatic undo (#909, `step.compensates`): a cancel never
   * refuses such a key — the cancel's own unwinding refunds and releases through it. Only
   * `effectKeyOf` and `effectKeyForTesting` set it, and the notice of a held tree, which a cancel may
   * have held (#1850): keys are issued (#825).
   */
  readonly isCompensation?: true;
  /**
   * The undo the write belongs to (`ExecutionLeaseRepository.beginUndo`), set by the core only, beside `isCompensation`: after
   * an `Immediate` stop a store lets the write pass while its tree's row records this undo as begun.
   */
  readonly undoId?: string;
}

/** What makes an `EffectKey` one (#825): a private member, which no object literal and no spread has. */
declare class EffectKeyMark {
  private readonly effectKeyMark: true;
}

/** What makes an `OutboundCallKey` one (#825). */
declare class OutboundCallKeyMark {
  private readonly outboundCallKeyMark: true;
}

/**
 * The key of one protected write — a fenced effect or a call that leaves the system (#825: only
 * `effectKeyOf` makes one for an application; a store's or a contract's test makes one with
 * `effectKeyForTesting`, `@agboss/core/testing/contracts`). Its mark is a private member, so neither
 * an object literal nor a copy (`{ ...key, token: key.token + 1 }`, which drops it) compiles as one;
 * and a key the framework did not make — a JavaScript caller's object, a cast — is refused at run
 * time, before anything runs: the framework knows the keys it made.
 */
export type EffectKey = EffectKeyFields & EffectKeyMark;

/**
 * A business key without a fingerprint of its own (#825): `effectKeyOf(executionContext, name, {
 * businessKey })`. Only `OutboundCalls.send` takes it — its request is its fingerprint; a fenced
 * effect needs `fingerprint` or `withoutFingerprint: true`.
 */
export type OutboundCallKey = EffectKeyFields & OutboundCallKeyMark;

/** A step, as a replay from another one names it (#508). */
export interface FencedEffectOrigin {
  readonly executionId: string;
  readonly nodeId: string;
  readonly visitNumber: number;
  /** Which item, for a step launched once per item of a list (#1621); absent on a record of a version up to 0.1.3. */
  readonly itemIndex?: number;
}

/** The marks, as types only (#825): no value exists, so none is made or checked against at run time. */
export type { EffectKeyMark, OutboundCallKeyMark };
