import type {
  LeaseAuditEventBase,
  ExecutionAuditEventKind,
} from "./execution-audit-log.repository.js";
import type { CostCounter } from "./cost-ledger.repository.js";
import type { OutboundCallStatus } from "./outbound-call.repository.js";
import type { EffectReliance, EffectUndoFacts } from "./effect-undo.js";

/**
 * The records of calls that leave the system (#505): what an intent keeps, as types only — the
 * root import loads no module for them.
 */

/** The error a failed call ended with: names and text only, never a payload. */
export interface OutboundCallFailure {
  readonly name: string;
  /** The code of its class (`static code`, else the class name; `Error` for a plain one). */
  readonly code: string;
  readonly message: string;
}

/** The step that made a call: its join keys. */
export interface OutboundCallStep {
  readonly nodeId: string;
  readonly visitNumber: number;
}

/** A call's declared price, reserved while pending and booked once when executed (#1843). */
export interface OutboundCallCost {
  /** Declared price in USD (finite, > 0). */
  readonly usd: number;
  /** Its ledger entry's id, minted with the record and kept by every attempt: booked at most once by `CostLedgerRepository.saveAll`. */
  readonly ledgerId: string;
  /** Service name charged in the usage record (`outbound:<target>` or `a2a:<who>`). */
  readonly service: string;
  /** Budget counters the execution held when the call was recorded. */
  readonly counters: readonly CostCounter[];
}

/** What is recorded before a call is sent. */
export interface OutboundCallIntent {
  /** The tree's root: what `app.outboundCallsOf` finds the call by. */
  readonly rootExecutionId: string;
  /** The execution whose step made the call. */
  readonly executionId: string;
  /** The workflow of that execution, by `name`: whose PII policies an operator's read masks it by. */
  readonly workflow: string;
  /** What the call goes to, for operators: `"payments"`. */
  readonly target: string;
  /** What it does there: `"charge"`. */
  readonly operation: string;
  /** The key sent with the call: the step's idempotency key and the call's name. */
  readonly idempotencyKey: string;
  /** The request as stored: its JSON, masked by the application's and the workflow's PII policies. */
  readonly request: string;
  /** The attempt about to be sent, from 1. */
  readonly attempt: number;
  /**
   * Who owns that attempt: an id the caller minted when it claimed it (recorded it, or moved it on with
   * `markPending`) — a random part, then the step that makes the attempt (`mintedOwner`, #1621): at most 255 characters, kept
   * and compared as they are. A new attempt is claimed only from the owner the claimer read.
   */
  readonly attemptOwner: string;
  readonly step: OutboundCallStep;
  /**
   * How long the call is kept once it ended, in milliseconds; `null` for good (`Ttl.Forever`). An end
   * made outside the call — an operator's, a late answer's — reads it here; none recorded: kept for good.
   */
  readonly ttl?: number | null;
  /** How long one attempt may take, in milliseconds: until then nobody settles it from outside the call. */
  readonly timeout?: number;
  /** Declared price of the call, reserved while pending and booked once when executed (#1843). */
  readonly cost?: OutboundCallCost;
}

/** What an operator says became of a call whose outcome nobody knew. */
export type OutboundCallSettledAs = "executed" | "not-executed";

/** Who acts on a call: an operator, in an organisation. */
export interface OutboundCallActor {
  readonly id: string;
  readonly orgId?: string;
}

/** An operator's word on a call left pending (`app.settleOutboundCall`), kept with the call. */
export interface OutboundCallSettlement {
  readonly outcome: OutboundCallSettledAs;
  /** When it was settled (ISO 8601, the application's `Clock`). */
  readonly settledAt: string;
  /** Who settled it; gone once the call was erased. */
  readonly actor?: OutboundCallActor;
  /** Why, masked by the calling workflow's PII policies; gone once the call was erased. */
  readonly reason?: string;
}

/** One call that left the system, as the store keeps it. */
export interface OutboundCallRecord extends OutboundCallIntent, EffectUndoFacts {
  readonly tenantId: string;
  /** The call's name (`effectKeyOf(executionContext, name)`). */
  readonly name: string;
  readonly status: OutboundCallStatus;
  /** The result's JSON, once `Completed`. */
  readonly result?: string;
  /** Why it failed, once `Failed`. */
  readonly failure?: OutboundCallFailure;
  /**
   * Set by a listing on a call whose sealed texts no key of the application opens (#1763): its `request`, `result` and
   * failure text are a placeholder, everything else is the row's. And on one whose stored record is damaged (#1843): only its
   * tenant, tree, name and status are the row's. Never stored; a read by key throws instead.
   */
  readonly unreadable?: true;
  /** The lease token of its last write. */
  readonly token: number;
  /** The execution whose lease made its last write (#508): whose lease tells whether its owner lives. */
  readonly leaseExecutionId: string;
  /** Its business key (#508): one call per tenant, name and business key. */
  readonly businessKey?: string;
  /** What it does, as a hash of its request (#508): another one under its business key conflicts. */
  readonly fingerprint?: string;
  /** Its business key's handle (#508, `EffectKey.businessKeyHash`): what reads show of it. */
  readonly businessKeyHash?: string;
  /** When it was recorded (ISO 8601, the application's `Clock`). */
  readonly recordedAt: string;
  /** When it last ended — `Completed` or `Failed`; none while `Pending`. */
  readonly endedAt?: string;
  /** An operator's word on how it ended; none when the call ended by itself, or was sent again since. */
  readonly settlement?: OutboundCallSettlement;
  /**
   * When its current attempt started (#658: claimed by `saveIfAbsent` or `markPending`, before it
   * was sent), ISO 8601 on the store's clock — the database's own where it has one; none on an
   * intent recorded before 0.1.1.
   */
  readonly attemptStartedAt?: string;
  /** When its first attempt started (#658), as `attemptStartedAt`: what a key's age is counted from. */
  readonly firstAttemptStartedAt?: string;
  /**
   * When `findByKey` read it (#658), on the same clock as `attemptStartedAt`: what the key's age is
   * measured to. Set by every read by key, never stored.
   */
  readonly readAt?: string;
  /**
   * The other attempts of the same step still pending (#1868): rows of a version up to 0.1.3, which kept one for each lease
   * the step ran under. Set by a read by key when there are any, never stored.
   */
  readonly otherAttempts?: readonly OutboundCallAttempt[];
}

/** The lease a pending intent was written under (#508): its tree key and the token it was held at. */
export interface OutboundCallLease {
  readonly tenantId: string;
  readonly leaseExecutionId: string;
  readonly token: number;
  /** The lease's holder when the caller names one (#1689): the lease at `token` of another holder is not this one. */
  readonly holderInstanceId?: string | undefined;
}

/** A pending attempt: the lease it was written under and who owns it. */
export interface OutboundCallAttempt extends OutboundCallLease {
  readonly attemptOwner: string;
}

/** A new attempt as its caller claims it: its number, the owner id the caller minted, and its own deadlines. */
export interface OutboundCallClaim {
  readonly attempt: number;
  readonly attemptOwner: string;
  /** This attempt's `OutboundCallIntent.timeout`: until it has passed nobody settles the call; left out: the one before stays. */
  readonly timeout?: number;
  /** `OutboundCallIntent.ttl` from now on; left out: the one before stays. */
  readonly ttl?: number | null;
  /**
   * The request this attempt sends, as `OutboundCallIntent.request` (#1910): a lookup compares against the one that went out last.
   * Left out: the one before stays, as it must while an earlier attempt may have arrived.
   */
  readonly request?: string;
  /**
   * The declared price of this attempt, as `OutboundCallIntent.cost` (#1843): reserved while it is pending and booked when it is
   * executed. `null`: it has none any more, the recorded one goes. Left out: the one before stays.
   */
  readonly cost?: OutboundCallCost | null;
}

/** An intent's state as a caller read it: what `markPending` compares before it moves it. */
export interface OutboundCallState {
  readonly status: OutboundCallStatus;
  readonly attempt: number;
  readonly attemptOwner: string;
}

/** How an attempt ended: `Completed` with its result, or `Failed` with its failure. */
export type OutboundCallEnding =
  | { readonly status: OutboundCallStatus.Completed; readonly result: string }
  | { readonly status: OutboundCallStatus.Failed; readonly failure: OutboundCallFailure };

/** What `relyOn` answers (#1621): the record as the same transaction saw it, or why there is none to rely on. */
export type OutboundCallReliance = EffectReliance<OutboundCallRecord>;

/** An end of a call made outside its lease, as `OutboundCallRepository.settle` takes it. */
export interface OutboundCallSettling {
  readonly tenantId: string;
  /** The key the call was sent with (`OutboundCallRecord.idempotencyKey`). */
  readonly idempotencyKey: string;
  /** The call as its caller read it: anything else is left as it is. */
  readonly expected: OutboundCallState & {
    /** What an operator had said of it by then; none: nobody had. */
    readonly settledAs?: OutboundCallSettledAs;
  };
  readonly ending: OutboundCallEnding;
  /** The operator's word, when this is one; left out, the call keeps the one it has. */
  readonly settlement?: OutboundCallSettlement;
  /** When the ended call may be removed; `null`: never. */
  readonly expiresAt: Date | null;
}

/** A pending call's declared price across tenants (`OutboundCallRepository.findAllPendingByCounters`). */
export interface PendingCallCost {
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly cost: OutboundCallCost;
}

/** The calls left pending too long, over every tenant (`OutboundCallRepository.pendingSince`). */
export interface StalePendingCalls {
  readonly count: number;
  /** The one whose current attempt started first; none when there is none. */
  readonly oldest?: OutboundCallRecord;
}

/**
 * An operator's word on a call of unknown outcome (`ExecutionAuditEventKind.OutboundCallSettled`, #1843):
 * the call, the outcome and who said so; never the reason or a result, which are kept with the call.
 */
export interface OutboundCallSettledRecord extends LeaseAuditEventBase {
  readonly kind: ExecutionAuditEventKind.OutboundCallSettled;
  readonly name: string;
  readonly target: string;
  readonly operation: string;
  readonly idempotencyKey: string;
  readonly attempt: number;
  readonly settledAs: OutboundCallSettledAs;
  /** The operator's pseudonym, and their organisation's; none without a key to make them. */
  readonly actor?: OutboundCallActor;
}

/**
 * A call of unknown outcome its execution was cancelled over (`ExecutionAuditEventKind.OutboundCallLeft`, #1843): no undo
 * depends on it, so the execution ended; the call stays listed until somebody settles it. An instance lost at that very
 * moment writes the row again.
 */
export interface OutboundCallLeftRecord extends LeaseAuditEventBase {
  readonly kind: ExecutionAuditEventKind.OutboundCallLeft;
  readonly name: string;
  readonly target: string;
  readonly operation: string;
  readonly idempotencyKey: string;
  readonly attempt: number;
  /** The step that made it: an action, or the agent whose tool did. */
  readonly step: OutboundCallStep;
}
