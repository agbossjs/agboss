import type { ExpectationQuery, StartExpectationStats } from "../describe/expected-bounds.js";
import type {
  PauseExecutionOptions,
  PauseOutput,
  StopOptions,
  StopOutput,
  UnpauseExecutionOptions,
  UnpauseOutput,
} from "./interrupt-types.js";
import type { ThreadStatusTransition } from "../turns/index.js";
import type { Class } from "../components/injection.js";
import type {
  ExecutionInputOf,
  ExecutionOptionsArgs,
  ExecutionOutputOf,
} from "../flow/generated-types.js";
import type { TenantValues } from "../flow/context/context-values.js";
import type { PauseActor, PauseToolCallSummary } from "../channels/pause-contexts.js";
import type { PendingPauseBase } from "../pause/index.js";
import type { PauseClosedReason, PauseKind, PauseStatus } from "../infrastructure/pause-record.js";
import type { ExecutionStreamEvent, TraceCallOptions } from "../run/types.js";
import type { Milliseconds } from "../units/index.js";
import type { ExecutionOutput } from "./execution-output.js";
import type { CancelOptions, CancelOutput } from "./cancel-types.js";
import type { SetPauseTimeoutRequest, PauseTimeoutChangeResult } from "./timeout-types.js";
import type { PauseReassignment, ReassignPauseRequest } from "./reassign-types.js";
import type { Page, PageQuery } from "./page.js";
import type { ExecutionFeedbackRequest } from "./feedback-request.js";
import type { ForkExecutionOutput, ForkExecutionRequest } from "./fork-types.js";
import type { ExecutionsQuery } from "./executions-query.js";
import type { PendingOutboundCallsQuery } from "./outbound-calls-query.js";
import type {
  TenantContextBranded,
  TenantListArgs,
  TenantPointArgs,
  TenantRequestArgs,
} from "./tenant-args.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history.repository.js";

export type * from "./execution-output.js";
export type * from "./cancel-types.js";
import type { DryRunOptions } from "./simulate-types.js";
export type * from "./reassign-types.js";
export type * from "./timeout-types.js";
import type { HealthReport } from "../health/health-check.js";
import type { ExecutionAuditEventRecord } from "../infrastructure/execution-audit-log.repository.js";
import type {
  OutboundCallPage,
  OutboundCallRecord,
} from "../infrastructure/outbound-call.repository.js";

/**
 * How an execution ended for its caller (#269, Q56, #1341): at a finish (`result.output`,
 * `result.finish`), paused (`result.pending`), stopped (kept as it stood, nothing undone) or
 * cancelled (what it had left undoable was undone). A failure is never a status — the call rejects.
 */
import type { ExecutionRole } from "./execution-role.js";
import type { AppCommands } from "./app-commands.js";

export enum ExecutionStatus {
  Finished = "finished",
  Paused = "paused",
  Stopped = "stopped",
  Cancelled = "cancelled",
}

/** What every leg of an execution takes, `execute` and `resume` alike. */
export interface CallOptions extends TraceCallOptions {
  /** Stops the run, like `app.cancel(threadId)`. */
  readonly signal?: AbortSignal | undefined;
  /**
   * Token and tool-call events while the run works. The listener may be `async`; it is not awaited,
   * and one that throws or rejects never fails the run (logged once, `stream.listener-failed`, #1124).
   */
  readonly onStream?: (event: ExecutionStreamEvent) => void;
  /** Extra LangGraph `configurable` keys for the run's nodes (the framework's own keys win). */
  readonly configurable?: Readonly<Record<string, unknown>>;
  /** Also return the full execution record (`result.record`, #270 AC16). */
  readonly includeRecord?: boolean;
}

/**
 * `app.execute(Start, input, options)` (#261): named like the `ExecutionContext` fields they fill —
 * the conversation to continue (`threadId`, omit for a new one), its owner, and the values of the
 * execution's contexts, typed per start by the generated `.agboss/types.d.ts`.
 */
export interface ExecutionOptions extends CallOptions {
  /**
   * The thread, in the execution's tenant (its key: tenant + thread): one it has is continued; an
   * id it does not have yet is created as the caller's own new thread (#262 Q4) — an idempotent id
   * the caller picked; the same id in another tenant is another thread. Created only once the
   * budgets pass: a refused execution creates nothing. A key's text (#538, `KeyTextRule`: 1–200
   * characters, no control or format character, no lone surrogate, NFC), else `ExecutionError.InvalidThreadId`. Omitted → a new thread with an id of its own.
   */
  readonly threadId?: string | undefined;
  /**
   * Who the thread belongs to (its access key, `executionContext.ownerId`). A new thread is bound
   * to it; continuing, resuming or cancelling a thread with another owner (or none for an owned
   * thread) throws `ExecutionError.ThreadOwnerMismatch` before anything runs. A key's text (#589: `keyTextRuleOf`),
   * else `validation.dto-invalid` naming `ownerId` and the rule, never the id.
   */
  readonly ownerId?: string | undefined;
  /**
   * The tenant's values (`ContextValues<T>` of the declared `TenantContext`): with nothing declared
   * `{ tenantId?, weight? }`, omitted → the tenant `"default"`. Validated before the first step
   * (invalid → `validation.dto-invalid`, `onRunRejected`), frozen, inherited by child executions.
   */
  readonly tenant?: TenantValues;
  /** The values of the declared `ExecutionContext` subclass; with the built-in class none. */
  readonly execution?: Readonly<Record<string, unknown>>;
  /**
   * How long the execution may take (#398 PR 2), `seconds(30)`: fixed on the application's `Clock`
   * at its start (a pause counts as time); past it the execution fails with
   * `LimitError.Deadline` (`limit.deadline`) before its next step or model call. A trusted mesh
   * caller's remaining time sets it too — the smaller wins. Omitted → none. At most 24 days (#1141).
   */
  readonly deadline?: Milliseconds;
  /**
   * Runs the execution as a dry run (#1620, ADR-0046): live reads, no write. Every `@Tool`, `@Action`,
   * `Idempotency` call, MCP server and A2A agent that would write is answered instead (by `mocks`,
   * the component's `simulate(input)`, or a value of its output DTO), the stores are overlays dropped
   * with the run and every `@Channel` is silent. The result carries `simulation`. `true` takes the defaults.
   */
  readonly dryRun?: boolean | DryRunOptions | undefined;
}

/**
 * What `app.resume` answers (#267): one pause, by its id — found anywhere in its execution tree —
 * and the decision for it, validated against its channel role's answer DTO (a tool approval: a
 * `ToolCallApprovalDecisionDto`).
 */
/**
 * What `app.resume` answers a pause with (#267): its id and exactly one of a typed `decision` or a
 * free-text `reply` — read by the pause's role's `@ChannelInterpreter`, the pause staying pending when
 * it cannot be read (`PauseError.UninterpretableReply`).
 */
export type ResumeRequest = DecisionResumeRequest | ReplyResumeRequest;

/** A pause answered with its decision. */
export interface DecisionResumeRequest {
  /** The pause's id: `result.pending[i].pauseId`, or the `ask.pauseId` its channel was sent. */
  readonly pauseId: string;
  /** The answer, checked against the pause's role (a tool approval: a `ToolCallApprovalDecisionDto`). */
  readonly decision: unknown;
  readonly reply?: never;
}

/** A pause answered with a free-text reply, as a webhook got it (`"ok, but only half"`). */
export interface ReplyResumeRequest {
  /** The pause's id: `result.pending[i].pauseId`, or the `ask.pauseId` its channel was sent. */
  readonly pauseId: string;
  /** The reply as it came, non-empty: its role's interpreter reads it with the pause's question. */
  readonly reply: string;
  readonly decision?: never;
}

/**
 * `app.resume(request, options)`: a resume finds what exists, so it takes keys and credentials only
 * — the tenant by its id (omitted → `"default"`) and who answers, as the pause's role says
 * (its `respondent` on `@ChannelRole`: the `ownerId` of a thread owner's, the `actor` of a
 * channel's — the person or system that answered). It runs on the context values the execution started with.
 */
export type ResumeOptions = OwnerResumeOptions | DelegateResumeOptions;

/**
 * Who calls and for which tenant, for what acts on a pause without running anything — `app.setPauseTimeout`
 * (#942): the caller fields of `ResumeOptions` and none of `CallOptions` (`signal`, `onStream`, …:
 * nothing executes, so they would be ignored; an object literal with one does not compile). Who may:
 * as an answer — the `ownerId` of a thread owner's pause, the `actor` of a channel's.
 */
export type PauseCallerOptions = OwnerPauseOptions | DelegatePauseOptions;

/** The caller of a `PauseRespondent.Owner` pause: checked against the thread's `ownerId`. */
export interface OwnerPauseOptions {
  readonly tenantId?: string | undefined;
  /** The thread's owner (omitted for a thread without one; another → `ExecutionError.ThreadOwnerMismatch`); a key's text (#589). */
  readonly ownerId?: string | undefined;
  readonly actor?: never;
  readonly anyAssignee?: never;
}

/**
 * The caller of a `PauseRespondent.Delegate` pause: the channel's side authenticated who calls; the
 * framework checks only that it is given and is a key's text (#589).
 */
export interface DelegatePauseOptions {
  readonly tenantId?: string | undefined;
  /**
   * Who calls, as the channel's side knows them (`{ id: "manager-17", orgId: "holding-hq" }`): the
   * `id` and the `orgId` (when given) are non-empty key's texts (#589).
   */
  readonly actor: PauseActor;
  readonly ownerId?: never;
  /**
   * The explicit override of the assignee rule (#1520): application code that answers as the system, or an operator, acts on a
   * pause assigned to someone else. `actor` still names who acts and is kept with the pause; the target's own permission
   * hooks are asked as ever. A channel never sets it: an answer that comes through one is its verified person's.
   */
  readonly anyAssignee?: boolean | undefined;
}

/** The answer of a `PauseRespondent.Owner` pause: checked against the thread's `ownerId`. */
export interface OwnerResumeOptions extends OwnerPauseOptions, CallOptions {}

/**
 * The answer of a `PauseRespondent.Delegate` pause: the channel's side authenticated who answers; the
 * framework records it (the pause's record, `onExecutionResume`) and checks only that it is given
 * and is a key's text (#589).
 */
export interface DelegateResumeOptions extends DelegatePauseOptions, CallOptions {}

/**
 * `app.close({ timeout })`: how long the stop takes at most (#265 S51, #367 S3: interrupted a grace
 * before) — default `@Application({ executionLimits: { shutdownTimeout } })`, else `seconds(25)`.
 */
export interface CloseOptions {
  /** How long the stop takes at most (`seconds(0)`: interrupts and stops waiting at once); at most 24 hours — a longer one rejects (#1141). */
  readonly timeout?: Milliseconds;
}

/**
 * A workflow, built and started: its container, graph (all assembly errors at once) and
 * `onStart` hooks. `execute` starts at a workflow start, `resume` continues a paused thread,
 * `close` runs `onStop` hooks and closes MCP connections.
 */
export interface App<TApp = unknown> extends AppCommands<TApp> {
  readonly name: string;
  readonly version: string;
  /** Startup warnings, e.g. a config changed without a version bump. */
  readonly warnings: readonly string[];
  /** One line per model use: its provider, reasoning and caching (the startup log). */
  readonly models: readonly string[];
  /** The workflow start a plain text goes to (input `WorkflowStartTextDto`), if the graph has one. */
  readonly textStart: Class | undefined;
  /** Which execution duties this instance runs (#1614, `CreateAppOptions.role`). */
  readonly role: ExecutionRole;
  /**
   * Runs the workflow from a `@WorkflowStart` class; `input` is typed by the generated
   * `.agboss/types.d.ts` (`agboss check`) and checked against the start's `input` at run time.
   */
  execute<TStart extends Class>(
    start: TStart,
    input: ExecutionInputOf<InstanceType<TStart>>,
    ...options: ExecutionOptionsArgs<InstanceType<TStart>>
  ): Promise<ExecutionOutput<ExecutionOutputOf<InstanceType<TStart>>>>;
  /**
   * Answers one pause (#267): found by `(options.tenantId, request.pauseId)` anywhere in its
   * execution tree (unknown, or another tenant's → `PauseError.UnknownPause`), checked against who may
   * answer it, its decision validated, then recorded (`Pending → Resolved`, atomic; a second
   * answer → `PauseError.Closed`) and the tree moved under its lease. With other pauses left the
   * execution pauses again with the rest. The result carries `threadId` and `executionId`.
   *
   * A rejection with a store's error does not say that the answer was refused: once recorded it is
   * durable, and the next take of the tree carries it out, on any instance. Do not act on it another way.
   */
  resume(
    request: ResumeRequest,
    ...options: TenantPointArgs<TApp, ResumeOptions>
  ): Promise<ExecutionOutput>;
  /**
   * Changes an open pause's deadline (#942, #1307): `expiresAt = now + timeout` — later or earlier than
   * the one it has —, or none (`Timeout.None`), by whoever may answer it (`actor` for a channel's pause,
   * `ownerId` for its thread owner's, as `resume`) and only when its target's `permitTimeoutChange` says
   * `true` (`PauseError.PermissionDenied` otherwise; fail closed). The channel and the listeners hear
   * `onPauseTimeoutChanged` and, `remindBefore` before the new deadline, "expiring"; the observers hear
   * `onPauseTimeoutChanged` once. `reason` goes to the pause's chain of custody, PII-masked. Refused: a
   * timeout that is no duration of at least `seconds(1)` (`PauseError.InvalidTimeout`), a pause that is
   * closed or past its deadline (`PauseError.Closed`), a deadline past the one the run (or quorum) made it
   * under or the chain's `escalationLimits` — `maxTotalTimeout`, `maxExtensions` — (`PauseError.EscalationLimitExceeded`;
   * `Timeout.None` is past any of them), a pause whose first send is still in flight (`PauseError.UpdateContended`); another
   * tenant's or an unknown pause is `PauseError.UnknownPause`. Atomic at the store against the expiry
   * look; a call that loses the store's compare-and-set to other writers 8 times in a row is
   * `PauseError.UpdateContended` (`pause.update-contended`; nothing changed, retry is safe).
   */
  setPauseTimeout(
    request: SetPauseTimeoutRequest,
    ...options: TenantPointArgs<TApp, PauseCallerOptions>
  ): Promise<PauseTimeoutChangeResult>;
  /**
   * Moves an open pause to other assignees, another channel or another target (#946, #1307d): by
   * whoever may answer it (as `setPauseTimeout`) and only when its target's `permitReassign` says `true`
   * (`PauseError.PermissionDenied` otherwise). A pause that stays with its target and channel is
   * changed in place — the same id, its `externalRef` kept, its deadline kept unless `timeout` says
   * otherwise — and its channel is told `onPauseReassigned`. One moved to another channel or target is
   * made again: a new pause with a new id (the old id answers nothing any more, `PauseError.Closed`,
   * reason `reassigned`) that the new channel is sent (`ChannelAsk.replaces` names the old id), while
   * the old channel is told `onPauseClosed(Reassigned)`; its chain of custody goes with it. The
   * agent and the step do not run again. The listeners and the observers hear one `onPauseReassigned`.
   * Refused: a pause that is closed or past its deadline (`PauseError.Closed`; of two reassignments, or
   * a reassignment and an answer, at the same moment exactly one wins), one reassigned as often as
   * its `escalationLimits.maxReassignments` allow (`PauseError.EscalationLimitExceeded`), a target
   * of another kind or other DTOs (`PauseError.IncompatibleTarget`), a bad assignee list
   * (`ValidationError.DtoInvalid`, `dto: "ReassignPauseRequest"`); another tenant's or an unknown pause is
   * `PauseError.UnknownPause`. The new id of a moved pause is returned to no caller: only its key. The new
   * send is made by this call; when the instance dies first, another instance's timers send it.
   */
  reassignPause(
    request: ReassignPauseRequest,
    ...options: TenantPointArgs<TApp, PauseCallerOptions>
  ): Promise<PauseReassignment>;
  /**
   * Cancels the thread's run: a running one is aborted (`executionContext.signal`; its `execute`
   * resolves with `ExecutionStatus.Cancelled` once what it had undoable is undone — an undo that
   * failed rejects with `ExecutionError.CompensationFailed`), a paused one is dropped (its `resume`
   * throws `PauseError.Closed`).
   *
   * How long it waits for a step that ignores its signal depends on where the step runs. One of this instance is waited
   * for up to `executionLimits.compensationTimeout`: what it still completes later is undone here, when it returns. One
   * that a child runs on another instance (`ChildPlacement.AnyWorker`) is waited for as long as that instance holds the
   * child's lease, since nobody here could undo later what it still does (#1850): it hears of the cancel within 10 s, and
   * after `compensationTimeout` the wait is logged once (`compensation.child-still-running`). When that instance is lost
   * while it ran an undoable action, whether the action took effect is unknown: all that is known is undone, then the tree
   * is held (`HoldReason.EffectOutcomeUnknown`, the actions named by `app.listHeld`) and this rejects with
   * `ExecutionError.HoldUndoBlocked`; once a person has looked, `app.liftHold` ends it cancelled.
   *
   * An outbound call whose outcome nobody knows (#1843) rejects nothing. When the step that made it has an undo, the cancel is
   * taken and answers `isUndoPending: true`: the tree stays held until the call is settled (`app.settleOutboundCall`), then a
   * call that was carried out is undone once. Without an undo the tree ends cancelled, and the call can still be settled.
   *
   * This call does not wait as long as the tree: it answers a running tree's cancel once the cancel is durable, and ends a
   * tree at rest itself for up to `compensationTimeout`. What is not over by then goes on under the tree's lease, and
   * `CancelOutput.isUndoPending` is `true`: a failure or a hold after the answer rejects nothing.
   * A thread the tenant does not have → `ExecutionError.UnknownThread`.
   */
  cancel(threadId: string, ...options: TenantPointArgs<TApp, CancelOptions>): Promise<CancelOutput>;
  /**
   * Stops the thread's execution where it stands (#1341b): what it did is kept and nothing is undone
   * (no `compensateWith` runs — that is `cancel`), and its `execute` / `resume` resolves with
   * `ExecutionStatus.Stopped` (`reason`, the spend, no `finish`). `mode` is `InterruptMode.AfterStep`
   * by default — the step in flight finishes and commits, none starts after it — or `Immediate`:
   * the step in flight is aborted (`executionContext.signal`, `onInterrupted` callbacks awaited) and
   * every new write of the tree is refused. A paused execution is ended at once (its open pauses
   * close as `TreeEnded`). The call returns `{ state }`: `Stopped` (halted before it returned),
   * `Stopping` (durable; its holder winds down) or `NotRunning` (nothing to stop, or already over).
   * Idempotent, and `Cancel > Stop`. A thread the tenant does not have → `ExecutionError.UnknownThread`.
   */
  stop(threadId: string, ...options: TenantPointArgs<TApp, StopOptions>): Promise<StopOutput>;
  /**
   * Pauses the thread's execution from outside (#1341c): nothing is undone, its checkpoint is kept, and
   * its `execute` / `resume` resolves `ExecutionStatus.Paused` with `isExternallyPaused: true` —
   * until `app.unpause`. `mode` is `InterruptMode.AfterStep` by default (the step in flight finishes
   * and commits, none starts) or `Immediate` (the step in flight is aborted and the tree's token is
   * fenced: its late writes are refused). One that rests at a business pause (`@ExternalTask`,
   * `@ToolApproval`) is `dual_paused`: no answer, deadline or channel decision moves it before
   * `app.unpause` (`app.resume` of an answer → `ExecutionError.ExternallyPaused`). The call returns
   * `{ state }`: `Paused` (frozen before it returned, a root still in the durable queue included), `Pausing` (durable; its holder parks) or
   * `NotRunning`. Idempotent; `Cancel > Stop > Pause` (a thread being cancelled or stopped →
   * `ExecutionError.AlreadyTerminal`). A thread the tenant does not have → `ExecutionError.UnknownThread`.
   */
  pause(
    threadId: string,
    ...options: TenantPointArgs<TApp, PauseExecutionOptions>
  ): Promise<PauseOutput>;
  /**
   * Lifts `app.pause` (#1341c): a tree parked at a step boundary continues from its last checkpoint
   * (`onExecutionResume`, `ResumeReason.Unpaused`), one at a business pause waits for its answer
   * again — taking at once what was decided or expired while frozen. Waits for a pause that is still
   * parking. A root of `app.enqueue` paused before it began is queued again in its place, and the call answers at once with
   * `{ status: "queued", … }` (`QueuedUnpauseOutput`), never waiting for a worker (#1890).
   * A thread not frozen from outside → `PauseError.NotPaused`; one that ended →
   * `ExecutionError.AlreadyTerminal`; a build that may not continue the tree (#1465) →
   * `ExecutionError.IncompatibleResume`, the tree still paused. A step or an observer's hook cannot lift the pause of the execution it runs in, nor a
   * step of its children or of an execution it called for → `PauseError.OwnExecution`, nothing changed: call it from outside (#1857). `app.stop`, `app.cancel` and
   * `app.pause` do work from a step of the same execution.
   */
  unpause(
    threadId: string,
    ...options: TenantPointArgs<TApp, UnpauseExecutionOptions>
  ): Promise<UnpauseOutput>;
  /**
   * Stops the app within the shutdown timeout (#261, #265, #367): no new executions, `onStop`, the
   * running ones awaited — interrupted a grace before its end, staying `running` for another instance —
   * the step bodies they left awaited in the grace, then `onDestroy`. A shorter `timeout` ends sooner.
   */
  close(options?: CloseOptions): Promise<void>;
  /**
   * Resolves when every entry logged so far is written (#1610): the `StepLogger` and `Logger` entries
   * of the steps — masked in the order of the calls, a project's asynchronous `@PiiPolicy` detector
   * included — handed to the `Logger` and the `loggerProvider`, which is flushed too. A call that
   * runs steps (`execute`, `resume`, `cancel`, `stop`, `unpause`) and `close()` do it before they return.
   */
  flushLogs(): Promise<void>;
  /**
   * The liveness probe (#300): no network, no database — the instance (`Unhealthy`, `stopping`,
   * from `close()` on) and its recovery loop (`Unhealthy` when its last sweep is older than three
   * sweep intervals). Never rejects.
   */
  checkLiveness(): Promise<HealthReport>;
  /**
   * The readiness probe (#300): liveness's components, every store's `ping()`, every model
   * provider's circuit breaker (open → `Degraded`, never a model call) and every
   * `@Application({ healthChecks })` check — at once, each under its timeout on the `Clock`. A check
   * that throws or times out is `Unhealthy` with its reason; the call never rejects.
   */
  checkReadiness(): Promise<HealthReport>;
  /**
   * The expected cost and latency of each start beside its worst case (#1550): the p50, p95 and p99 of the
   * active duration, the wall duration, the output tokens and the spend of the `Finished` root executions
   * this instance ran, from its rolling window of the latest 1,000 per start. A percentile whose sample is
   * too small (10, 20 and 100 for p50, p95, p99) is `null`, never extrapolated. Advisory: nothing it reports
   * changes a hard bound. `query`: `tenantId`, `windowMs`, `maxSamples`, `build` (`current` by default, a build
   * id or `all`), `profile`; numbers only, no tenant id or execution id in the answer.
   */
  executionExpectations(query?: ExpectationQuery): Promise<readonly StartExpectationStats[]>;
  /**
   * The audit log of one execution tree (#501), oldest first: who took its lease over and which of
   * its steps stopped because it lost it — the rows of `ExecutionAuditLogRepository`, masked like
   * observer events, readable while the tree runs and kept `retention.auditLog`. Another tenant's
   * tree has none.
   */
  auditLogOf(tree: ExecutionTreeQuery): Promise<readonly ExecutionAuditEventRecord[]>;
  /**
   * Every call that left the system from one execution tree (#505), in the order recorded, with
   * its state — the intents of `OutboundCallRepository`, requests masked. Another tenant's tree has
   * none.
   */
  outboundCallsOf(tree: ExecutionTreeQuery): Promise<readonly OutboundCallRecord[]>;
  /**
   * A page of a tenant's calls left pending (#505, #825): what waits for reconciliation, or for an
   * operator — at most `limit` (default 100, at most 1000), from the cursor `after` (a page's
   * `next`), in the order recorded. A call pending for the whole read is listed exactly once.
   */
  pendingOutboundCallsOf(query: PendingOutboundCallsQuery): Promise<OutboundCallPage>;
  /**
   * A page of pauses (#943, #1307e), oldest made first: by `status` (default `Pending`), `target`
   * (a `@ToolApproval` / `@ExternalTask` class or its name), `channel` (a `@Channel` class or its name), `assignee`, `externalRef` and
   * `expiringBefore` (`Date`, or an ISO 8601 text with its zone), at most `limit` (1 to 1000, default 100), from
   * the `cursor` of the page before; `nextCursor` is there while more may follow. The cursor is a
   * position in the order the pauses were made, so a pause that opens or closes between two pages
   * never makes another skipped or repeated. A pause's id is NOT shown
   * unless `includePauseIds: true` is asked (then every item has it) — the id of any pause is the
   * right to answer it (a thread without an `ownerId` is answered by the id alone), so hand it only
   * to a caller who may; a thread's owner reads his pause's id from `result.pending`; its `pauseKey` is always
   * there. Its `ask` is masked by its workflow's observability policies. An application that
   * declares a `tenantContext` needs `{ tenantId }` or `{ allTenants: true }`, else it rejects with
   * `ValidationError.TenantRequired`; another tenant's pauses are never listed without `allTenants`.
   * Without a `tenantContext`, `{ allTenants: true }` lists every tenant's too (#1690), never together with a `tenantId`.
   * An invalid query is a `ValidationError.DtoInvalid` (`PausesQuery`).
   */
  listPauses(...query: TenantListArgs<TApp, PausesQuery>): Promise<Page<ListedPause>>;
  /**
   * One kept root execution of a tenant (#1324e), or `undefined` when none is kept under that id
   * (the application keeps its history only with `historyTtl`; another tenant's execution is none).
   * An application that declares a `tenantContext` needs `{ tenantId }`, else it rejects with
   * `ValidationError.TenantRequired` before any store is read.
   */
  getExecution(
    executionId: string,
    ...options: TenantPointArgs<TApp>
  ): Promise<ExecutionHistoryRecord | undefined>;
  /**
   * The status history of a thread (#1341d), oldest change first: one `ThreadStatusTransition` per
   * change of its status — `running`, `paused`, `stopping`, `stopped`, `cancelling`, `cancelled`,
   * `finished`, … — with the `trigger` (`start`, `pause`, `stop`, `cancel`, …), the operator's
   * `reason` and `actor` when a command gave them, and the lease's `leaseToken`. Each row is
   * written in the very transaction of its change (a lease mark, a record's status write), so none
   * is missing or orphaned after a crash. Empty for an unknown thread, another tenant's thread, and
   * a thread whose workflow keeps no history (`historyTtl: Ttl.None`) once its tree has ended.
   * An application that declares a `tenantContext` needs `{ tenantId }`, else it rejects with
   * `ValidationError.TenantRequired`.
   */
  getStatusHistory(
    threadId: string,
    ...options: TenantPointArgs<TApp>
  ): Promise<readonly ThreadStatusTransition[]>;
  /**
   * A page of the kept root executions, oldest start first (#1324e): by `startedAfter` (inclusive) /
   * `startedBefore` (exclusive), `workflow` and `status`, from the cursor of the page before. The
   * store applies the filters and pages by a keyset (#1030): a page holds `limit` records unless it
   * is the last — go on while `nextCursor` is there. The status is that of the last rest: a paused execution that is
   * cancelled stays `paused` here until it has ended, with `owedEffects` while it waits for a child (#1850). An application that declares a `tenantContext` needs `{ tenantId }` or
   * `{ allTenants: true }`, else it rejects with `ValidationError.TenantRequired`.
   */
  listExecutions(
    ...query: TenantListArgs<TApp, ExecutionsQuery>
  ): Promise<Page<ExecutionHistoryRecord>>;
  /**
   * Feedback on a kept execution (#1030): appended to its history row in one atomic step — while
   * the execution runs, rests paused or has ended — so the save that finishes it never wipes it.
   * Its `comment` and `tags` are masked by the PII policies of its workflow before they are kept.
   * `true` when appended; `false` when the history holds no execution of that tenant and id.
   * Rejects with `HistoryError.NotConfigured` (`history.not-configured`) when no workflow keeps a
   * history (`retention.executionRecords` left out, or every `historyTtl` is `Ttl.None`), and with
   * `ValidationError.DtoInvalid` (`ExecutionFeedbackRequest`) for a request that is not valid. An
   * application that declares a `tenantContext` needs `{ tenantId }`, else it rejects with
   * `ValidationError.TenantRequired` before any store is read.
   */
  recordFeedback(...request: TenantRequestArgs<TApp, ExecutionFeedbackRequest>): Promise<boolean>;
  /**
   * Time-travel (#1621): a new execution that starts right before `fromStep` (`"<nodeId>"` or `"<nodeId>:<visit>"`) of a
   * kept one, on the state its earlier steps left — they run again never, so none is paid for or written twice. A dry run
   * unless `dryRun: false`: no write is made, a surrogate stands for each masked value of the source, and `result.fork` names
   * them and the writes a live fork could do. A live one is refused wherever the record does not prove that going on is
   * safe: an approval, a check or undone work before the step, a changed workflow, another caller behind a router, a masked
   * value, a write the caller did not name. The fork has an execution id and a thread of its own and never moves the source.
   * Rejects with `ForkError` (`fork.*`) before any model call: also for no kept record or one that is not whole, an unknown
   * or ambiguous step, a step inside a parallel launch, a compacted, unreadable or still running record.
   */
  fork(...request: TenantRequestArgs<TApp, ForkExecutionRequest>): Promise<ForkExecutionOutput>;
  /** Resolves a service or component from the app's internal container. */
  resolve<T>(token: Class<T>): T;
  /** Whether the workflow uses a tool of this name (local, MCP or knowledge-base search). */
  hasTool(name: string): boolean;
}

/** Which pauses `app.listPauses` reads (#943, #1307e); the tenant is its scope, named per its application. */
export interface PausesQuery extends PageQuery {
  /** Default `Pending`; several: any of them. */
  readonly status?: PauseStatus | readonly PauseStatus[];
  /** Only pauses waiting under this pause target: its class, or its name. */
  readonly target?: Class | string;
  /** Only pauses asked through this channel: its `@Channel` class, or its name. */
  readonly channel?: Class | string;
  /** Only pauses assigned to this one (a pool's member counts). */
  readonly assignee?: string;
  /** Only the pause that carries this external reference (a ticket id of the channel). */
  readonly externalRef?: string;
  /**
   * Only the pause of this id (#1520): what a channel transport (a webhook, a poller, a socket) reads to learn the pause's
   * `tenantId` from the id its button or comment carries — `{ allTenants: true, pauseId, includePauseIds: true }` on a
   * tenanted application, one indexed lookup, so a 64-byte Telegram `callback_data` needs only the id.
   */
  readonly pauseId?: string;
  /** Only pauses whose deadline is before it (`Date`, or an ISO 8601 text with its zone); one with no deadline is never listed. */
  readonly expiringBefore?: Date | string;
  /**
   * Show the `pauseId` of a delegated pause too (default `false`). A pause's id is the right to
   * answer it: ask for it only for a caller who may answer.
   */
  readonly includePauseIds?: boolean;
}

/** One pause as `app.listPauses` shows it: `pauseId` per the rule of `result.pending`, `pauseKey` always. */
export interface ListedPause extends PendingPauseBase {
  readonly kind: PauseKind;
  /** The tenant the pause belongs to: what `resume`, `reassignPause` and `setPauseTimeout` need on a tenanted application (an `allTenants` listing holds several). */
  readonly tenantId: string;
  /** The tool call an approval waits on, masked by the pause's workflow's observability policies. */
  readonly toolCall?: PauseToolCallSummary;
  /** Who answered a closed pause (`undefined` while open, or when its channel decided). */
  readonly actor?: PauseActor;
  /** The pause's one-way key: what a metric, a log or an error calls it in place of its id. */
  readonly pauseKey: string;
  readonly status: PauseStatus;
  readonly rootExecutionId: string;
  readonly threadId: string;
  readonly askedAt: Date;
  readonly expiresAt?: Date;
  /** Why a closed pause closed. */
  readonly reason?: PauseClosedReason;
  readonly closedAt?: Date;
}

/** Which tree `app.auditLogOf` and `app.outboundCallsOf` read: the tenant's root execution. */
export interface ExecutionTreeQuery {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/**
 * An app whose types ask for no tenant, as the testing toolkit and the transports hold it: a call that
 * needs a tenant may omit it for the compiler — an application that declares a `tenantContext` still
 * refuses it at run time (`ValidationError.TenantRequired`). `createApp` returns the stricter
 * `App<InstanceType<TApplication>>`.
 */
export type AnyTenantApp = App<TenantContextBranded<false>>;

export type * from "./feedback-request.js";
export type * from "./executions-query.js";
export type * from "./outbound-calls-query.js";
