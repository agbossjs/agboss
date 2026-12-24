import type { Milliseconds, Usd } from "../units/index.js";
import type { Clock } from "../infrastructure/clock.js";
import type { ExecutionIdentity } from "../infrastructure/execution-lease.repository.js";
import type { PendingPause } from "../pause/types.js";
import type { AnyTenantApp } from "./types.js";

/**
 * What a transport that runs executions under ids of its own (#807: A2A tasks, design §4.1.5,
 * §4.3.2) may do to one execution tree, from any instance (internal, `@agboss/core/internal`):
 * cancel it by its root execution id — never its thread's other runs —, read where it is from the
 * durable records (what an observer event missed), and fence a reserved id no execution started
 * under.
 */

/** One root execution of an application: its tenant, its id and its thread. */
export interface ExecutionTreeOfThread {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  /**
   * Its thread; `undefined` when the caller knows of none — a start refused or lost after its id was claimed never had one
   * (#1471). Said, never left out, and never an empty text: that is no thread's id and is refused.
   */
  readonly threadId: string | undefined;
}

/** A cancel of one execution tree: who asks (`ownerId`, kept with the request). */
export interface ExecutionCancelRequest extends ExecutionTreeOfThread {
  readonly ownerId?: string | undefined;
  /**
   * How long the call waits for the end of a tree at rest, its undo included (#1863); past it the call answers `Requested` and
   * the end goes on. Absent: until the tree has ended.
   */
  readonly endsWithin?: Milliseconds | undefined;
  /** Told what an end failed on that the call no longer waited for. */
  readonly onLateFailure?: ((error: unknown) => void) | undefined;
}

/** What `cancelExecution` found and did; in every case the request is kept until the tree ends. */
export enum ExecutionCancelOutcome {
  /** It ran on this instance: its signal aborted, it resolves cancelled (`ExecutionStatus.Cancelled`). */
  Aborted = "aborted",
  /** It rested, paused for an answer or parked by an operator: ended here as cancelled (its pauses withdrawn, its undo run). */
  Ended = "ended",
  /** It runs on another instance: its holder stops within one lease renewal (or recovery ends it). Or its end here takes longer than `endsWithin`. */
  Requested = "requested",
  /** It has not started: the request stops it before its first step when it does. */
  AwaitingStart = "awaiting-start",
  /** It had ended already: nothing to cancel, the request withdrawn. */
  AlreadyOver = "already-over",
}

/** Where an execution tree is, as its durable records say. */
export enum DurableExecutionStatus {
  /** No record, no checkpoint, no paused run, no row in the durable queue: it has not started (or never will). */
  NotStarted = "not-started",
  /** Its record runs (or a checkpoint shows it began, or it waits in the durable queue): a holder moves it, or will. */
  Running = "running",
  /** It rests paused. */
  Paused = "paused",
  /** It reached a finish. */
  Finished = "finished",
  /** It failed (its record's reason). */
  Failed = "failed",
  /** It was cancelled. */
  Cancelled = "cancelled",
  /** It was stopped (#1341). */
  Stopped = "stopped",
}

export type DurableExecutionState =
  | { readonly status: DurableExecutionStatus.NotStarted }
  | { readonly status: DurableExecutionStatus.Running }
  | { readonly status: DurableExecutionStatus.Paused; readonly pending: readonly PendingPause[] }
  | {
      readonly status: DurableExecutionStatus.Finished;
      readonly finish: string;
      readonly output: unknown;
      /**
       * What the tree spent (#844): its record's cost — the spend its end event reports, its
       * strategies' memory update included — else its last checkpoint's, so a status repaired from
       * the records still signs its run report.
       */
      readonly spentUsd: Usd;
      /** The tokens it used (#1318). */
      readonly spentTokens?: number;
    }
  | { readonly status: DurableExecutionStatus.Failed; readonly reason: string }
  | { readonly status: DurableExecutionStatus.Cancelled }
  | { readonly status: DurableExecutionStatus.Stopped };

/** What a workflow's app does to one of its trees. */
export interface WorkflowExecutionControl {
  cancelExecution(request: ExecutionCancelRequest): Promise<ExecutionCancelOutcome>;
  executionStateOf(tree: ExecutionTreeOfThread): Promise<DurableExecutionState>;
}

/** What an application instance does to one of its trees. */
export interface ExecutionControl extends WorkflowExecutionControl {
  /**
   * Keeps a reserved id now, so that no execution can ever start under it: `true` when this call
   * kept it, `false` when an execution (or another fence) kept it first.
   */
  claimExecutionId(identity: ExecutionIdentity): Promise<boolean>;
}

const controls = new WeakMap<object, ExecutionControl>();

/** Remembers an instance's control by its app (and by its infrastructure, for its own observers). */
export const rememberExecutionControl = (
  instance: Pick<AnyTenantApp, "execute"> | object,
  control: ExecutionControl,
): void => {
  controls.set(instance, control);
};

/**
 * The execution control of an app, or of an instance by its infrastructure; one not built by
 * `createApp` (a test double) has none.
 */
export const executionControlOf = (
  instance: Pick<AnyTenantApp, "execute"> | object,
): ExecutionControl | undefined => controls.get(instance);

/** What `end` answers, or `Requested` once `endsWithin` has passed: the end goes on, and one that fails then is told. */
export async function answeredWithin(
  clock: Pick<Clock, "sleep">,
  { endsWithin, onLateFailure }: ExecutionCancelRequest,
  end: Promise<ExecutionCancelOutcome>,
): Promise<ExecutionCancelOutcome> {
  if (endsWithin === undefined) return end;
  const released = new AbortController();
  const passed = clock.sleep(endsWithin, released.signal).then(() => undefined);
  try {
    const outcome = await Promise.race([end, passed]);
    if (outcome !== undefined) return outcome;
  } finally {
    released.abort();
  }
  end.catch((error: unknown) => onLateFailure?.(error));
  return ExecutionCancelOutcome.Requested;
}
