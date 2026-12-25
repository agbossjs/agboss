import type { FingerprintKeys } from "../infrastructure/fenced-effect-key.js";
import type { RunnableConfig } from "../langchain-adapter/runnables.js";
import { ExecutionCancelledError } from "./errors.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import { Clock, systemClock } from "../infrastructure/clock.js";
import type { FrameLease, ParentExecution } from "../flow/context/frame.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";
import type { RunStream } from "../run/stream/run-stream.js";
import type { SpanEmitter } from "../tracing/internal-spans.js";
import type { PassTrace } from "../tracing/frame-trace-of.js";

/** The id of one run (one `execute`, kept by its resumes) — not the conversation thread. */
export type ExecutionId = string & { readonly __brand: "ExecutionId" };

/** Marks a string as a run id (the framework's own ids; tests building a context). */
export const runIdOf = (id: string): ExecutionId => id as ExecutionId;

/**
 * The run as the framework's own code knows it (internal; projects read `ExecutionContext`, #280):
 * built once per `execute` / `resume` and the same for every node of the run.
 */
export interface RunContext {
  /** Unique per run; the same after a resume. */
  readonly runId: ExecutionId;
  /** The conversation the run belongs to (`ExecutionOutput.thread`). */
  readonly threadId: string;
  /** Aborted by `app.cancel(thread)` or by the caller's own `signal`. */
  readonly signal: AbortSignal;
  /**
   * The execution's own signal before any parallel launch's `giveUp` signal is combined into
   * `signal` (#1341): stays untouched through nested launches and local child workflows so
   * execution-level interrupts and the caller's signal always outrank `Dropped`.
   */
  readonly executionSignal?: AbortSignal | undefined;
  /** Who the thread belongs to (`execute(…, { ownerId })`); only that owner may continue it. */
  readonly ownerId?: string;
  /** The tenant the run works for (#261): `"default"` when it names none. */
  readonly tenantId: string;
  /** The validated input of the workflow start the run began at (`{}` when unknown); kept by its resumes. */
  readonly input: Readonly<Record<string, unknown>>;
  /** A child execution's place in its tree (#263): its parent and its item; absent at the root. */
  readonly tree?: ExecutionTreePlace;
  /** The lease the run's steps run under (#471); absent outside a pass. */
  readonly lease?: FrameLease | undefined;
  /** The workflow's observability mask (#505): what its steps' outbound calls store of a request. */
  readonly observability?: ObservabilityMask | undefined;
  /**
   * The application's PII field key (#508): what a business key's handle in an error is keyed by,
   * unless the execution has a key of its own (#334).
   */
  readonly correlationKey?: string | undefined;
  /**
   * The application's idempotency keys (#825, #1317, `idempotencySecret` and the previous one): what a
   * business key's fingerprint is keyed by. None without `idempotencySecret`.
   */
  readonly fingerprintKeys?: FingerprintKeys | undefined;
  /**
   * The caller's `onStream` as a sink (#1004): only an agent's answering model call and its tool
   * calls write to it. Absent without `onStream`; a child execution shares its parent's.
   */
  readonly stream?: RunStream | undefined;
  /**
   * The trace this pass runs in (#1611): what its steps' frames derive their `FrameTrace` from when no
   * span of the framework's own exists. Absent in a unit runner: its frames carry none.
   */
  readonly trace?: PassTrace | undefined;
  /** The application's tracing (#1611): what its steps' frames make spans with; none without a `tracerProvider`. */
  readonly tracing?: SpanEmitter | undefined;
}

/** Where a child execution stands (#263): the execution and step that launched it, its item. */
export interface ExecutionTreePlace {
  readonly parent: ParentExecution;
  readonly itemIndex?: number | undefined;
}

/** A run context with defaults: its own thread, the default tenant, a signal nobody aborts, no input. */
export function newRunContext(context: {
  readonly runId: string;
  readonly threadId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly ownerId?: string | undefined;
  readonly tenantId?: string | undefined;
  readonly input?: Readonly<Record<string, unknown>> | undefined;
  readonly lease?: FrameLease | undefined;
}): RunContext {
  return {
    runId: runIdOf(context.runId),
    threadId: context.threadId ?? context.runId,
    signal: context.signal ?? new AbortController().signal,
    input: context.input ?? {},
    tenantId: context.tenantId ?? DEFAULT_TENANT_ID,
    ...(context.ownerId === undefined ? {} : { ownerId: context.ownerId }),
    ...(context.lease === undefined ? {} : { lease: context.lease }),
  };
}

/** The services of a run that live in LangGraph's `configurable` (internal). */
export interface RunServices {
  readonly run: RunContext;
  /** The application's clock: a tool call's timeout runs on it (#262). */
  readonly clock?: Clock;
}

/** What a node reads of its run (internal): the run context plus the services nodes need. */
export interface NodeRunContext {
  readonly run: RunContext;
  readonly runId: ExecutionId;
  readonly threadId: string;
  /** The application's clock; the system's for a graph run without one (a slice, a bare graph). */
  readonly clock: Clock;
}

const isRunContext = (value: unknown): value is RunContext =>
  typeof value === "object" && value !== null && "runId" in value && "signal" in value;

/**
 * The run of a node (internal): the `RunContext` the app put into `configurable.run`; a graph run
 * without one (a slice, a bare graph in a test) gets a context of `fallbackRunId`.
 */
export function extractRunContext(
  config: RunnableConfig | undefined,
  fallbackRunId: string,
): NodeRunContext {
  const conf: Record<string, unknown> = config?.configurable ?? {};
  const run = isRunContext(conf.run)
    ? conf.run
    : newRunContext({ runId: fallbackRunId, signal: config?.signal });
  return {
    run,
    runId: run.runId,
    threadId: run.threadId,
    clock: conf.clock instanceof Clock ? conf.clock : systemClock,
  };
}

/** A cancelled run stops before its next model or tool call. */
export function throwIfCancelled(run: RunContext): void {
  if (run.signal.aborted) throw new ExecutionCancelledError({ message: "the run was cancelled" });
}
