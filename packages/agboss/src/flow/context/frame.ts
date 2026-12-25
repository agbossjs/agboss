import type { HandledErrorRecord } from "../runtime/child-records.js";
import type { InterruptCleanups } from "./interrupt-cleanup.js";
import { openFrameParts, withReport, type CleanupBudget } from "./frame-interrupt.js";
import {
  assertNoHold,
  heldEndOf,
  isRemembered,
  keptUnderWay,
  type CallsUnderWay,
  type StepHold,
} from "./frame-hold.js";
import type { FingerprintKeys } from "../../infrastructure/fenced-effect-key.js";
import { StepLocal } from "../../core/step-local.js";
import { registerSpanTraceSource } from "../../core/diagnostics/span-trace.js";
import { spanFramesOf } from "./frame-span-trace.js";
import { idempotencyKeyOf } from "./idempotency.js";
import { noteAsPartOf } from "./effect-makers.js";
import type { StepDescriptor, WorkflowDescriptor } from "./execution-context.js";
import type { ContextFields } from "./context-values.js";
import type { TenantContext } from "./tenant-context.js";
import type { InboundMesh } from "../../mesh/inbound-mesh.js";
import type { ExecutionOrigin } from "../../mesh/mesh-envelope.js";
import type { ExecutionDeadline } from "../../budgets/execution-deadline.js";
import type { ObservabilityMask } from "../../pii/observability-mask.js";
import type { ExecutionObserverManager } from "../../core/observer-manager.js";
import type { FrameLease } from "./frame-lease.js";
import type { FrameServices } from "./frame-services.js";
import { otelSeam, type FrameTrace } from "./frame-trace.js";
import type { SpanEmitter } from "../../tracing/internal-spans.js";

export type { FrameLease, FrameServices, FrameTrace };

/**
 * The frame of a step (#280 S18): what the injected `ExecutionContext` reads. The node runner
 * enters one per node visit, the agent loop a nested one per tool call (with `callId`); each is
 * closed in `finally` when its step or tool call ends, and a read through a closed frame fails —
 * it never falls back to the frame around it.
 */

/** The flat fields of one execution, the same in every frame of it. */
export interface ExecutionFacts {
  readonly executionId: string;
  readonly threadId: string;
  readonly ownerId: string | undefined;
  readonly signal: AbortSignal;
  readonly workflow: WorkflowDescriptor;
  /** The execution's tenant (#261): frozen, linked to the application. */
  readonly tenant: TenantContext;
  /** The project's own fields of the execution (`execute(…, { execution })`), frozen. */
  readonly values: ContextFields;
  /** The index of a child launched per item (#263); `undefined` for a root or a single child. */
  readonly itemIndex?: number | undefined;
  /** The execution that launched this one and its launching step (#263); `undefined` at the root. */
  readonly parent?: ParentExecution | undefined;
  /**
   * The call chain a mesh call of this tree carries (#398): set on a root's frames — the chain its
   * request arrived with and its own hop; a child's calls carry its root's.
   */
  readonly mesh?: InboundMesh | undefined;
  /** Where its request came from (#398 PR 2): a trusted peer's, kept in its contexts. */
  readonly origin?: ExecutionOrigin | undefined;
  /** Its deadline (#398 PR 2), kept in its contexts: what its mesh calls claim of it. */
  readonly deadline?: ExecutionDeadline | undefined;
  /** The deadline of the quorum launch this step is a branch of (#945), kept in its contexts. */
  readonly quorumDeadlineAt?: string | undefined;
  /**
   * The lease the execution's steps run under here (#471): the root's for the root and its
   * `CurrentProcess` children, a `ChildPlacement.AnyWorker` child's own; `undefined` where none is
   * held (a reply interpreter, a budget's `maxSpend()`, an ancestor rebuilt on another instance).
   */
  readonly lease?: FrameLease | undefined;
  /** The automatic undo this frame runs, by its name on the tree's fence row: its effect keys carry it. */
  readonly undoId?: string | undefined;
  /**
   * What the workflow's observability policies show of a value (#120 AC7): how an outbound call's
   * request is stored (#505); `undefined` where the frame has no workflow (a unit runner).
   */
  readonly observability?: ObservabilityMask | undefined;
  /**
   * The execution's observers, masked by its workflow's policies (#1343): what a component inside a
   * step tells its hooks through (`reportFrameEvent`); `undefined` where none observes (a unit runner).
   */
  readonly observer?: ExecutionObserverManager | undefined;
  /** What makes the spans of calls that are no LangChain run, and binds the OpenTelemetry context (#1611); none without a `tracerProvider`. */
  readonly tracing?: SpanEmitter | undefined;
  /**
   * The key a business key's handle is made with (#508): the execution's PII key — its own (#334),
   * else the application's. None where no key is available: an error then shows no handle.
   */
  readonly correlationKey?: string | undefined;
  /**
   * The application's idempotency keys (#825, `@DatabaseStorage({ idempotencySecret,
   * previousIdempotencySecret })`): what a business key's fingerprint is keyed by — the same on
   * every instance, and nothing else is keyed by them. None without `idempotencySecret`.
   */
  readonly fingerprintKeys?: FingerprintKeys | undefined;
}

/** A child's parent (#263): its execution and the step that launched the child. */
export interface ParentExecution {
  readonly execution: ExecutionFacts;
  readonly step: StepDescriptor;
}

/** The root of an execution's tree: the execution itself when it has no parent. */
export function rootFactsOf(execution: ExecutionFacts): ExecutionFacts {
  let current = execution;
  while (current.parent !== undefined) current = current.parent.execution;
  return current;
}

/** The executions from the root of its tree down to `execution`. */
export function executionsFromRootOf(execution: ExecutionFacts): readonly ExecutionFacts[] {
  const line: ExecutionFacts[] = [execution];
  for (let parent = execution.parent; parent !== undefined; parent = parent.execution.parent)
    line.unshift(parent.execution);
  return line;
}

/** The level of an execution in its tree, from 1 at the root. */
export function depthOf(execution: ExecutionFacts): number {
  let depth = 1;
  for (let current = execution.parent; current !== undefined; current = current.execution.parent)
    depth += 1;
  return depth;
}

/** What a frame is opened with. */
export interface FrameSpec {
  readonly execution: ExecutionFacts;
  readonly step: StepDescriptor;
  /** The trace context of the step (#1610): none where the step has no span of the framework's own. */
  readonly trace?: FrameTrace | undefined;
  readonly services?: FrameServices;
  /** The failure the `.onError` side path this step runs on took in (#1316f); `undefined` off a side path. */
  readonly handledError?: HandledErrorRecord;
  /**
   * What ends the whole execution (#1843), where `execution.signal` ends this frame's work alone and no frame of the tree is
   * open around it: a branch's, which its sibling's failure aborts, an undo's own bound. Else the frame around it says so.
   */
  readonly whole?: AbortSignal | undefined;
  /** Where the holds the step meets are kept, for whoever opens the frame and reads them after it closed (#1843); else the frame's own. */
  readonly hold?: StepHold | undefined;
}

/** An open (or closed) frame. */
export interface Frame extends FrameSpec {
  readonly services: FrameServices;
  readonly isClosed: () => boolean;
  /** The OpenTelemetry span active when the frame opened (#1609): another one active later was opened inside it. */
  readonly activeAtOpen?: FrameTrace | undefined;
  /** `executionContext.onInterrupted` (#1341b): cleanups run only if this frame's step is interrupted. */
  readonly interrupts: InterruptCleanups;
  /** The hold the step met (#1763), shared by the frames of its tree opened inside it. */
  readonly hold: StepHold;
  /** Aborted once the whole execution ends or is handed over, never by a bound of this frame's work alone (#1843). */
  readonly whole: AbortSignal;
  /** The calls this frame's work sent and has no end of yet (#1843). */
  readonly underWay: CallsUnderWay;
  /** Outbound calls whose outcome became unknown in this frame, including `onUnknown: "fail"` (#1843). */
  readonly unknownOutbound: Map<string, string>;
  /** Shared `shutdownTimeout` cleanup budget across nested frames unwinding together (#1341). */
  readonly cleanupBudget: CleanupBudget;
}

const storage = new StepLocal<Frame>();

// an error made inside a step carries its `Span trace` (#1325c)
registerSpanTraceSource(() => {
  const frame = storage.getStore();
  return frame === undefined ? [] : spanFramesOf(frame.step, frame.execution);
});

/** The frame the current async context runs in; `undefined` outside any execution. */
export const currentFrame = (): Frame | undefined => storage.getStore();

/** Runs `work` in a new frame, closed when `work` settles (also when it throws or pauses); it ends with the hold its step met. */
export const runInFrame = <TResult>(
  spec: FrameSpec,
  work: () => Promise<TResult>,
): Promise<TResult> => framed(spec, work, true);

/**
 * Runs a part of the current step in a frame of its own, for its trace alone: it ends with what `work` gave or threw. The step
 * around it ends with the hold — here the hold would take the place of an answer another system gave (#1843).
 */
export const runInSpanFrame = <TResult>(
  spec: FrameSpec,
  work: () => Promise<TResult>,
): Promise<TResult> => framed(spec, work, false);

async function framed<TResult>(
  spec: FrameSpec,
  work: () => Promise<TResult>,
  endsHeld: boolean,
): Promise<TResult> {
  let closed = false;
  const outer = currentFrame();
  const same =
    outer !== undefined &&
    !outer.isClosed() &&
    rootFactsOf(outer.execution).executionId === rootFactsOf(spec.execution).executionId;
  const parts = openFrameParts(spec, outer, same);
  const { services, cleanups, hold, cleanupBudget, interrupted, release } = parts;
  const { signal } = spec.execution;
  const active = same ? outer : undefined;
  const whole = spec.whole ?? active?.whole ?? signal;
  const underWay = new Map() as CallsUnderWay;
  const unknownOutbound = new Map<string, string>();
  const activeAtOpen = otelSeam.activeTrace?.();
  const frame: Frame = {
    ...spec,
    ...{ services, isClosed: () => closed, interrupts: cleanups.interrupts, hold, cleanupBudget },
    ...{ whole, underWay, unknownOutbound, activeAtOpen },
  };
  return storage.run(frame, async () => {
    try {
      const result = await work();
      if (isRemembered(whole)) keptUnderWay(hold, underWay);
      if (!whole.aborted && endsHeld) assertNoHold(hold);
      if (signal.aborted) await interrupted();
      return result;
    } catch (error) {
      if (isRemembered(whole, error)) keptUnderWay(hold, underWay);
      await interrupted(error);
      throw endsHeld ? heldEndOf(hold, error, whole) : error;
    } finally {
      closed = true;
      cleanups.closed();
      release();
    }
  });
}

/**
 * A tool call's frame inside its agent's: the same step with the call's id and its own key; with
 * `signal`, the call's own (the execution's and the call's timeout, #280 S45).
 */
export function toolCallFrameOf(
  parent: FrameSpec,
  callId: string,
  services: FrameServices = {},
  signal?: AbortSignal,
): FrameSpec {
  const { step, execution } = parent;
  const idempotencyKey = idempotencyKeyOf({
    executionId: execution.executionId,
    nodeId: step.nodeId,
    visitNumber: step.visitNumber,
    itemIndex: step.itemIndex,
    callId,
  });
  const callExecution = signal === undefined ? execution : Object.freeze({ ...execution, signal });
  const call = Object.freeze({ ...step, callId, idempotencyKey });
  noteAsPartOf(step, call);
  return { execution: callExecution, step: call, services, trace: parent.trace };
}

/**
 * Runs a tool call's work in its own frame inside the current step's (#280): `step.callId` set,
 * closed when the call ends while the agent's step goes on. Outside any step (an agent loop run on
 * its own) the work runs as it is.
 */
export function inToolCallFrame<TResult>(
  callId: string,
  services: FrameServices,
  work: () => Promise<TResult>,
  signal?: AbortSignal,
): Promise<TResult> {
  const step = currentFrame();
  return step === undefined
    ? work()
    : runInFrame(toolCallFrameOf(step, callId, withReport(step.services, services), signal), work);
}

/** Where an agent's loop is (#268 S93): its model call in the visit, the failed validations so far. */
export interface LoopProgress {
  readonly toolLoopIteration: number;
  readonly validationAttempts: number;
}

/**
 * Runs a part of an agent's loop — a model call, a tool call, an approval — in a frame of the
 * current step with the loop's progress on `step` (#268 S93), closed when the work ends; outside
 * any step the work runs as it is.
 */
export function inLoopFrame<TResult>(
  progress: LoopProgress,
  work: () => Promise<TResult>,
): Promise<TResult> {
  const frame = currentFrame();
  if (frame === undefined || frame.isClosed()) return work();
  const step = Object.freeze({ ...frame.step, ...progress });
  noteAsPartOf(frame.step, step);
  const { execution, services, trace } = frame;
  return runInFrame({ execution, step, services, trace }, work);
}
