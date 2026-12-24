import type { DataMap } from "./data-map.js";
import { EXECUTION_AUDIT_LOG_DATA_MAP } from "./service-data-maps.js";
import { Injectable } from "../components/decorators.js";
import { IN_MEMORY_DATABASE, treeKeyOf } from "./in-memory-database.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import type { FencedEffectOrigin } from "./fenced-effect.repository.js";
import type { OutboundCallActor, OutboundCallSettledAs } from "./outbound-call-record.js";
import type { OutboundCallStatus } from "./outbound-call.repository.js";
import type { ExecutionTree } from "./execution-tree.repository.js";

/**
 * Infrastructure (#501): the audit log — an append-only record of what happened to the leases of an
 * application's execution trees: who took a tree's lease over (`Takeover`) and which step stopped
 * because it lost it (`HandedOver`). Identities and tokens only, never a payload; masked like
 * observer events. Always written, whatever `retention.executionRecords` says, before the observers
 * hear of it, and readable while the tree runs (`app.auditLogOf`); the recovery sweep removes the
 * rows older than `@Application({ retention: { auditLog } })` (default `hours(24)`). Listed only in
 * `@Application({ providers })`; the built-in default is in memory, `SqliteExecutionAuditLogRepository`
 * keeps it in the application's SQLite file.
 */

/** What a row of the audit log records. */
export enum ExecutionAuditEventKind {
  /** An instance took a tree's lease over (`onExecutionLeaseTakeover`). */
  Takeover = "takeover",
  /** A step stopped without failing: its lease was lost or fenced, or the app stopped (`onStepHandedOver`). */
  HandedOver = "handed-over",
  /** A step's fenced effect (#500) ran, was replayed, joined or was refused (`onIdempotencyRun`). */
  IdempotencyRun = "idempotency-run",
  /** A step's call that leaves the system (#505) moved: recorded, sent, reconciled… (`onOutboundCall`). */
  OutboundCall = "outbound-call",
  /** An operator settled a call of unknown outcome (`app.settleOutboundCall`, #1843). */
  OutboundCallSettled = "outbound-call-settled",
}

/** What happened to a call that leaves the system (#505), as the audit log keeps it. */
export enum OutboundCallEventOutcome {
  /** Its intent was recorded, before anything was sent. */
  Recorded = "recorded",
  /** It was sent and answered: its result stored. */
  Sent = "sent",
  /** It was completed before: its stored result came back, nothing sent. */
  Replayed = "replayed",
  /** Left pending, `reconcile` found that it happened: its result stored, nothing sent. */
  Reconciled = "reconciled",
  /** Left pending, `reconcile` found that it never arrived: it goes out again, the same key. */
  NotSent = "not-sent",
  /** Left pending, nobody could say what happened: the step fails, the intent stays pending. */
  Unknown = "unknown",
  /** The other system definitely did not carry it out (`isDefiniteFailure`): the intent is failed. */
  Failed = "failed",
  /**
   * `send` threw an error that does not prove the other system did not act (#657: a 5xx, a reset
   * connection, a client timeout): the intent stays pending, and the next call reconciles it.
   */
  Ambiguous = "ambiguous",
  /**
   * Answered after a newer attempt took the intent over (#508): two attempts reached the other
   * system — its answer not stored, an error in the log.
   */
  AttemptSuperseded = "attempt-superseded",
  /** The same call was being made by this instance: its outcome shared, nothing sent again. */
  Joined = "joined",
  /**
   * Found pending under another execution's lease that had expired (#508): that lease closed now
   * (`closedLease`), so its holder writes nothing under it again — the call is reconciled here.
   */
  LeaseClosed = "lease-closed",
  /**
   * Refused before anything was recorded or sent: its tree's cancel is durable (#909,
   * `ExecutionError.CancelFenced`) — the step stops, the tree unwinds as cancelled. Told with
   * attempt 0 and a `Pending` status: no intent or attempt was made.
   */
  Cancelled = "cancelled",
  /**
   * Answered after an operator had settled it (#1843): what the other system said replaces the operator's
   * word when it was carried out; an entry in the log either way.
   */
  AnsweredAfterSettlement = "answered-after-settlement",
}

/** The state of the lease that wrote a pending intent, as `leaseStateOf` finds it (#508). */
export enum OutboundCallLeaseState {
  /** Held at the token, not expired: its attempt is in flight. */
  Live = "live",
  /** Released, or its token moved on: the attempt's owner is gone. */
  Ended = "ended",
  /** Expired at the token, closed by the check now: the owner is gone, and fenced from here on. */
  LeaseClosed = "lease-closed",
}

/** How one call of a fenced effect (#500) went, as the audit log keeps it. */
export enum IdempotencyRunEventOutcome {
  /** The write ran now (`IdempotencyRunStatus.Ran`). */
  Ran = "ran",
  /** The stored result came back, the write did not run again (`IdempotencyRunStatus.Replayed`). */
  Replayed = "replayed",
  /** The call joined one in flight on the same key (`IdempotencyRunStatus.Joined`). */
  Joined = "joined",
  /** The lease or the scope's mark refused the call (`ExecutionError.Fenced`): nothing written. */
  Refused = "refused",
  /** Its tree's cancel is durable (#909, `ExecutionError.CancelFenced`): the write did not run. */
  Cancelled = "cancelled",
}

/** What the instance that took a tree's lease over does with the tree. */
export enum LeaseTakeoverReason {
  /** The recovery sweep continues it from its last checkpoint. */
  Recovered = "recovered",
  /** A resume moves it with an answer. */
  Resumed = "resumed",
  /** A cancel ends it. */
  Cancelled = "cancelled",
  /** The recovery sweep finishes its automatic undo (#340 PR 4). */
  Unwinding = "unwinding",
  /** A worker runs or reclaims a `ChildPlacement.AnyWorker` child under its own lease (#333). */
  RemoteChild = "remote-child",
  /** Its holder took its yielded lease back after waiting for remote children, at a new token. */
  Reclaimed = "reclaimed",
  /** A pause's deadline passed: the expiry look moves its tree (#941). */
  Expired = "expired",
}

/** Why a step was handed over. */
export enum HandOverReason {
  /** Its lease expired or another instance took it (`ExecutionLeaseLostError`). */
  LeaseLost = "lease-lost",
  /** An external system refused one of its writes (`ExecutionError.Fenced`, #471). */
  Fenced = "fenced",
  /** The instance stopped past its shutdown timeout (`ApplicationStoppingError`). */
  ApplicationStopping = "application-stopping",
}

/** Where the hand-over was found first: the innermost part of the step that stopped. */
export enum HandOverSite {
  /** The step's own code (an action, a router, an agent's model call). */
  Step = "step",
  /** A tool call. */
  Tool = "tool",
  /** A tool interceptor (#384). */
  ToolInterceptor = "tool-interceptor",
  /** An automatic undo action (#340). */
  Compensation = "compensation",
  /** A branch of a parallel launch (#273). */
  Branch = "branch",
  /** A child workflow's step in its parent (#263). */
  Child = "child",
}

/** The step a row is about: its join keys. */
export interface AuditEventStep {
  readonly nodeId: string;
  readonly visitNumber: number;
  readonly idempotencyKey: string;
}

/** What every row carries: when, which tree and execution, and the lease. */
export interface ExecutionAuditEventBase {
  readonly kind: ExecutionAuditEventKind;
  /** When it happened (ISO 8601, the application's `Clock`). */
  readonly occurredAt: string;
  readonly tenantId: string;
  /** The tree's root: what `app.auditLogOf` finds the row by. */
  readonly rootExecutionId: string;
  /** The execution whose lease was taken over, or whose step was handed over. */
  readonly executionId: string;
  /** The lease scope (`executionContext.fence.scopeKey`). */
  readonly scopeKey: string;
  /** The lease's token: the new holder's for a takeover, the stopped holder's for a hand-over. */
  readonly token: number;
  /** The instance that took the lease over, or whose step was handed over. */
  readonly holderInstanceId: string;
}

/** A takeover of a tree's lease (`ExecutionAuditEventKind.Takeover`). */
export interface LeaseTakeoverRecord extends ExecutionAuditEventBase {
  readonly kind: ExecutionAuditEventKind.Takeover;
  readonly reason: LeaseTakeoverReason;
  /** The holder whose lease had expired (the store's `takenOverFrom`), when the store names it. */
  readonly previousHolderInstanceId?: string;
  readonly previousToken?: number;
  /** The tree's head checkpoint when the lease was taken, where the take reads it. */
  readonly checkpointId?: string;
  /** The W3C `traceparent` of the span the step (or the lost pass) was at (#1611): the hex only, never `tracestate`. */
  readonly traceparent?: string;
}

/** A step handed over (`ExecutionAuditEventKind.HandedOver`). */
export interface StepHandedOverRecord extends ExecutionAuditEventBase {
  readonly kind: ExecutionAuditEventKind.HandedOver;
  readonly reason: HandOverReason;
  readonly site: HandOverSite;
  readonly step: AuditEventStep;
  /** The newer token the external system saw, when it said (a fenced write). */
  readonly observedToken?: number;
  /** The W3C `traceparent` of the span the step (or the lost pass) was at (#1611): the hex only, never `tracestate`. */
  readonly traceparent?: string;
}

/** One call of a step's fenced effect (`ExecutionAuditEventKind.IdempotencyRun`), never its result. */
export interface IdempotencyRunRecord extends ExecutionAuditEventBase {
  readonly kind: ExecutionAuditEventKind.IdempotencyRun;
  /** The effect's name (`effectKeyOf(executionContext, name)`). */
  readonly name: string;
  readonly outcome: IdempotencyRunEventOutcome;
  readonly step: AuditEventStep;
  /** The token the stored result was first written under (a replay on a newer lease: the older). */
  readonly writtenToken?: number;
  /** A business key's replay of what another step or execution wrote (#508): that step. */
  readonly replayedFrom?: FencedEffectOrigin;
  /** The newer token the store saw, when it refused the call. */
  readonly observedToken?: number;
}

/**
 * One move of a step's call that leaves the system (`ExecutionAuditEventKind.OutboundCall`, #505):
 * never its request or its result.
 */
export interface OutboundCallEventRecord extends ExecutionAuditEventBase {
  readonly kind: ExecutionAuditEventKind.OutboundCall;
  /** The call's name (`effectKeyOf(executionContext, name)`). */
  readonly name: string;
  readonly target: string;
  readonly operation: string;
  /** The intent's state after the move. */
  readonly status: OutboundCallStatus;
  readonly attempt: number;
  readonly outcome: OutboundCallEventOutcome;
  readonly step: AuditEventStep;
  /** A business key's replay of a call another step or execution made (#508): that step. */
  readonly replayedFrom?: FencedEffectOrigin;
  /**
   * The newer attempt that took the intent over while this one was in flight (#508, `AttemptSuperseded`):
   * both reached the other system.
   */
  readonly supersededBy?: number;
  /**
   * The lease of another execution this call closed (#508, `LeaseClosed`): it had expired with
   * this intent's attempt pending under it — the token it was held at, never one nobody held.
   */
  readonly closedLease?: OutboundCallClosedLease;
}

/** A lease an outbound call closed (#508): its tree, its execution and the token it was held at. */
export interface OutboundCallClosedLease {
  readonly rootExecutionId: string;
  readonly leaseExecutionId: string;
  readonly token: number;
}

/**
 * An operator's word on a call of unknown outcome (`ExecutionAuditEventKind.OutboundCallSettled`, #1843):
 * the call, the outcome and who said so; never the reason or a result, which are kept with the call.
 */
export interface OutboundCallSettledRecord extends ExecutionAuditEventBase {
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

/** One row of the audit log. */
export type ExecutionAuditEventRecord =
  | LeaseTakeoverRecord
  | StepHandedOverRecord
  | IdempotencyRunRecord
  | OutboundCallEventRecord
  | OutboundCallSettledRecord;

/** The outcomes a row written before #825 names by their old values. */
const RENAMED_OUTCOMES: Readonly<Record<string, OutboundCallEventOutcome>> = {
  superseded: OutboundCallEventOutcome.AttemptSuperseded,
  "lease-superseded": OutboundCallEventOutcome.LeaseClosed,
};

/**
 * A row of the audit log as this version names it (#825, the migration of rows written before):
 * an outbound call's `superseded` is `attempt-superseded`, its `lease-superseded` is `lease-closed`
 * and its `supersededLease` is `closedLease`. Every other row, and a row already current, as it is.
 */
export function currentAuditEventOf(record: ExecutionAuditEventRecord): ExecutionAuditEventRecord {
  if (record.kind !== ExecutionAuditEventKind.OutboundCall) return record;
  const { supersededLease, ...rest } = record as OutboundCallEventRecord & {
    readonly supersededLease?: OutboundCallClosedLease;
  };
  // #554: the table's own keys only — an outcome named "constructor" is no old name
  const outcome = Object.hasOwn(RENAMED_OUTCOMES, record.outcome)
    ? (RENAMED_OUTCOMES[record.outcome] ?? record.outcome)
    : record.outcome;
  if (supersededLease === undefined && outcome === record.outcome) return record;
  const closed = supersededLease === undefined ? {} : { closedLease: supersededLease };
  return { ...rest, outcome, ...closed };
}

export abstract class ExecutionAuditLogRepository {
  /** Whether the store answers (#300): one fast round trip. */
  abstract ping(): Promise<void>;

  /** Appends a row; rows are never changed. */
  abstract save(record: ExecutionAuditEventRecord): Promise<void>;

  /** The rows of one tree of a tenant, oldest first; rows of one moment in the order saved. */
  abstract findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly ExecutionAuditEventRecord[]>;

  /**
   * Removes the rows that happened before `cutoff` (the recovery sweep, `now - retention`; a retention
   * of none is a cutoff of now) of the trees `isEnded` says have ended, and gives the number removed
   * (`onTtlSweep`'s count). A row of a tree that has not ended — live or paused — is never removed,
   * whatever its age: the takeover of a tree reads its hand-over rows to charge the passes the
   * previous holder lost (#853). A tree that ended stays ended, so asking `isEnded` once per tree
   * (a tree with several rows is asked once) before the rows go is safe.
   */
  abstract deleteExpired(cutoff: Date, isEnded: EndedTree): Promise<number>;
}

/** Whether a tree has ended (finished, failed or was cancelled): terminal, it never turns live again. */
export type EndedTree = (tree: ExecutionTree) => Promise<boolean>;

/** The built-in default: the rows in this instance's memory (a test's instances share them). */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryExecutionAuditLogRepository extends ExecutionAuditLogRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_AUDIT_LOG_DATA_MAP;

  constructor(private readonly database: InMemoryDatabase) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  save(record: ExecutionAuditEventRecord): Promise<void> {
    this.database.executionAuditLog.push(structuredClone(record));
    return Promise.resolve();
  }

  findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly ExecutionAuditEventRecord[]> {
    const found = this.database.executionAuditLog
      .filter((row) => row.tenantId === tenantId && row.rootExecutionId === rootExecutionId)
      // a stable sort: rows of one moment keep the order they were saved in
      .sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt));
    return Promise.resolve(found.map((row) => structuredClone(row)));
  }

  async deleteExpired(cutoff: Date, isEnded: EndedTree): Promise<number> {
    const rows = this.database.executionAuditLog;
    const expired = rows.filter((row) => Date.parse(row.occurredAt) < cutoff.getTime());
    const ended = new Map<string, boolean>();
    for (const { tenantId, rootExecutionId } of expired) {
      const key = treeKeyOf(tenantId, rootExecutionId);
      if (!ended.has(key)) ended.set(key, await isEnded({ tenantId, rootExecutionId }));
    }
    // rows saved while the tree was asked about are not in `expired`: an index is no safe handle
    const gone = new Set(
      expired.filter((row) => ended.get(treeKeyOf(row.tenantId, row.rootExecutionId)) === true),
    );
    rows.splice(0, Infinity, ...rows.filter((row) => !gone.has(row)));
    return gone.size;
  }
}
