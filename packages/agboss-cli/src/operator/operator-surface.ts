import type {
  CancelOptions,
  CancelOutput,
  ExecutionAuditEventRecord,
  ExecutionFeedbackRequest,
  ExecutionHistoryRecord,
  ExecutionOutput,
  ExecutionsQuery,
  ExecutionTreeQuery,
  HealthReport,
  OutboundCallPage,
  OutboundCallRecord,
  PendingOutboundCallsQuery,
  ListedPause,
  Page,
  PauseCallerOptions,
  PauseExecutionOptions,
  PauseOutput,
  PausesQuery,
  PauseReassignment,
  PauseTimeoutChangeResult,
  PauseAssignment,
  ReassignPauseRequest,
  ResumeOptions,
  ResumeRequest,
  SetPauseTimeoutRequest,
  SettleOutboundCallRequest,
  StopOptions,
  StopOutput,
  ThreadStatusTransition,
  UnpauseExecutionOptions,
} from "@agboss/core";

/**
 * The one transport seam beneath the operator commands (#1624): `pauses`, `threads` and, later, `executions`,
 * `health` and `db` call an `OperatorSurface`, never an `App` — so a remote control plane (`--remote <url>`, #1626)
 * and an MCP front (#1625) reuse every command spec and every line of formatting by providing another surface.
 * The local one runs the application in this process on its stores (`local-surface.ts`).
 */

/** The tenant a listing reads: one, or every tenant's. */
export interface TenantScope {
  readonly tenantId?: string | undefined;
  readonly allTenants?: true | undefined;
}

/** What `--dry-run` of a pause change reports: the open pause as it is, and what the call would change. */
export interface PauseDryRunResult extends PauseAssignment {
  readonly dryRun: true;
  readonly pauseKey: string;
  readonly tenantId: string;
  readonly target: string;
  readonly channel?: string | undefined;
  readonly expiresAt?: Date | undefined;
  /** The request as given (the pause's id left out): what the call would change. */
  readonly wouldChange: Readonly<Record<string, unknown>>;
}

/** What `--dry-run` of `threads cancel` and `threads stop` reports: nothing is marked or written. */
export interface ThreadInterruptDryRunResult {
  readonly dryRun: true;
  readonly threadId: string;
  readonly tenantId: string;
  readonly wouldAffect: "running" | "paused" | "none";
}

export interface OperatorSurface {
  readonly mode: "local" | "remote";
  listPauses(query: PausesQuery & TenantScope): Promise<Page<ListedPause>>;
  answerPause(request: ResumeRequest, caller: ResumeOptions): Promise<ExecutionOutput>;
  reassignPause(
    request: ReassignPauseRequest & { readonly dryRun?: boolean },
    caller: PauseCallerOptions,
  ): Promise<PauseReassignment | PauseDryRunResult>;
  setPauseTimeout(
    request: SetPauseTimeoutRequest & { readonly dryRun?: boolean },
    caller: PauseCallerOptions,
  ): Promise<PauseTimeoutChangeResult | PauseDryRunResult>;
  cancelThread(
    threadId: string,
    options: CancelOptions & { readonly dryRun?: boolean },
  ): Promise<CancelOutput | ThreadInterruptDryRunResult>;
  stopThread(
    threadId: string,
    options: StopOptions & { readonly dryRun?: boolean },
  ): Promise<StopOutput | ThreadInterruptDryRunResult>;
  pauseThread(threadId: string, options: PauseExecutionOptions): Promise<PauseOutput>;
  unpauseThread(threadId: string, options: UnpauseExecutionOptions): Promise<ExecutionOutput>;
  getThreadHistory(
    threadId: string,
    options: { readonly tenantId?: string | undefined },
  ): Promise<readonly ThreadStatusTransition[]>;
  listExecutions(query: ExecutionsQuery & TenantScope): Promise<Page<ExecutionHistoryRecord>>;
  getExecution(
    executionId: string,
    options: { readonly tenantId?: string | undefined },
  ): Promise<ExecutionHistoryRecord | undefined>;
  getAuditLog(tree: ExecutionTreeQuery): Promise<readonly ExecutionAuditEventRecord[]>;
  getOutboundCalls(tree: ExecutionTreeQuery): Promise<readonly OutboundCallRecord[]>;
  getPendingOutboundCalls(query: PendingOutboundCallsQuery): Promise<OutboundCallPage>;
  settleOutboundCall(
    request: Omit<SettleOutboundCallRequest, "actor"> & {
      /** Who settles it; a remote control plane knows who by the token. */
      readonly actor?: SettleOutboundCallRequest["actor"];
      readonly tenantId?: string;
    },
  ): Promise<OutboundCallRecord>;
  recordFeedback(request: ExecutionFeedbackRequest): Promise<boolean>;
  checkHealth(probe: "readiness" | "liveness"): Promise<HealthReport>;
  /**
   * The stores that stop the GC of ended trees' fence rows (#1689): each one an erasure reaches with no `holdsDataOf`, as
   * `name (Class)`. Only the local surface knows them (`agboss doctor`).
   */
  readonly fenceGcBlockers?: (() => readonly string[]) | undefined;
  close(): Promise<void>;
}
