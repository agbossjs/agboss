import type { InterruptCleanup } from "./interrupt-cleanup.js";
import type { Class } from "../../components/injection.js";
import type { HandledErrorRecord } from "../runtime/child-records.js";
import type { ComponentRecord } from "../runtime/records.js";
import type { ApplicationContext } from "./application-context.js";
import type { TenantContext } from "./tenant-context.js";

import type { ExecutionOrigin } from "../../mesh/mesh-envelope.js";
/**
 * The execution context (#280, #261): the one context of an execution, injected through the
 * constructor (`deps: [ExecutionContext]`, `constructor(private readonly executionContext:
 * ExecutionContext)`). It holds data about the current execution and its current step only — no
 * container, no I/O — and is read-only. Wiki → Components.
 */

/** A `@Workflow` class (`executionOf(W)`, `WorkflowDescriptor.type`). */
export type WorkflowClass = Class;

/** A component in the live context: its class and its `name` (the stable key, #272). */
export interface ComponentDescriptor extends ComponentRecord {
  readonly type: Class;
}

/** The workflow an execution runs, as plain data (observer events, records; #261 Q42). */
export interface WorkflowRecord {
  readonly name: string;
  readonly version: string;
  /** The version the execution started on (differs from `version` after a deploy and a resume). */
  readonly startedVersion: string;
  /**
   * The fingerprint of what the workflow runs now (#268 S93: the one join key) — its config, flow,
   * every text a model reads; the `configHash` of `agboss describe --json` and of its records.
   */
  readonly configHash: string;
}

/** The workflow an execution runs: its class, `name`, the version now and the one it started on. */
export interface WorkflowDescriptor extends WorkflowRecord {
  readonly type: WorkflowClass;
}

/** One visit of a node as plain data (`event.step`): the serialized `StepDescriptor` (#261 Q42). */
export interface StepRecord {
  readonly component: ComponentRecord;
  /** The node's id in `result.path`, traces and the key: its `name` (`critic-agent#2` for a copy). */
  readonly nodeId: string;
  /** The pass through this node in the execution, from 1 — the counter `maxVisits` checks. */
  readonly visitNumber: number;
  /** `${executionId}:${nodeId}:${visitNumber}[:${itemIndex}][:${callId}]` — the same on a retry. */
  readonly idempotencyKey: string;
  /** The model's tool-call id while a tool call runs; `undefined` everywhere else. */
  readonly callId: string | undefined;
  /** The item's index in a per-item launch (#273), from 0; `undefined` otherwise. */
  readonly itemIndex: number | undefined;
  /** Which copy of a repeated agent this is (#273), from 1; `1` when the agent is not repeated. */
  readonly copyNumber: number;
  /**
   * The agent's tool-loop iteration (#268 S93): its model call in this visit, from 1 — during the
   * call and the tool calls its move asks for; `undefined` outside an agent's model and tool calls.
   * Not part of `idempotencyKey` (#335).
   */
  readonly toolLoopIteration: number | undefined;
  /**
   * How many of the step's answers and tool arguments failed validation so far (#268 S93), each
   * sent back to its model for another try; `0` outside an agent's loop.
   */
  readonly validationAttempts: number;
  /**
   * During an automatic undo (#340): the step its undo action undoes — its key is this step's
   * `idempotencyKey` + `:compensation`; `undefined` everywhere else (an undo on a side path too).
   */
  readonly compensates?: StepRecord;
  /**
   * The step runs once more after its execution was cancelled, for what it did to be undone (#1843): a call it made was found
   * to be carried out, and its undo needs what the step returns. It gets the stored results of its calls and makes no new one.
   */
  readonly isForUndo?: true;
}

/** One visit of a node: different in each parallel branch and in each tool call. */
export interface StepDescriptor extends StepRecord {
  readonly component: ComponentDescriptor;
}

/**
 * The current execution: the type and the DI token. The injected object is not a snapshot — every
 * read gives the current execution and step; a read outside an execution, or after the step it
 * belongs to ended, throws `ExecutionContextUnavailableError`.
 */
export abstract class ExecutionContext {
  // `declare`: the framework sets them on its own instance; a subclass adds its fields only
  /** Unique per execution; the same after a resume. */
  declare readonly executionId: string;
  /** The conversation the execution belongs to (`ExecutionOutput.thread`). */
  declare readonly threadId: string;
  /** Who the thread belongs to (`execute(…, { ownerId })`); `undefined` for a thread without one. */
  declare readonly ownerId: string | undefined;
  /**
   * The organization the execution works for (#261): the execution's one `TenantContext` — the
   * project's subclass when the application declares one — and through it `tenant.application`.
   */
  declare readonly tenant: TenantContext;
  /** The running instance (#1316f): the one `ApplicationContext`, the same as `tenant.application`. */
  declare readonly application: ApplicationContext;
  /**
   * The failure the `.onError` side path this step runs on took in (#1316f): `error`, the node it
   * failed at and the one that took it; the same in the branches of a launch on that path; `undefined` off a side path.
   */
  declare readonly handledError: HandledErrorRecord | undefined;
  /** Aborted by `app.cancel(threadId)` or by the caller's own `signal`. */
  declare readonly signal: AbortSignal;
  declare readonly workflow: WorkflowDescriptor;
  declare readonly step: StepDescriptor;
  /** The index of a child launched per item (#263); `undefined` for a root or a single child. */
  declare readonly itemIndex: number | undefined;
  /** The parent execution (#263): the one that launched this child; `undefined` at the root. */
  declare readonly parent: this | undefined;
  /** The root execution; `root === this` at the root. */
  declare readonly root: this;
  /** The level in the execution tree, from 1 at the root. */
  declare readonly depth: number;
  /**
   * Where the request came from (#398 PR 2): the calling application, its execution, workflow and
   * step and the hops before — set only for a request of an authenticated mesh peer whose envelope's
   * signature was verified (a child has its root's); `undefined` otherwise.
   */
  declare readonly origin: ExecutionOrigin | undefined;
  /**
   * Whether the execution is a shadow of an online experiment (#1665): a dry run mirrored from live traffic, metered apart
   * from every production budget. `false` for any other execution.
   */
  declare readonly isShadowExperiment: boolean;
  /** The nearest execution of `workflow` in the chain, this one included; `undefined` when none. */
  declare readonly executionOf: (workflow: WorkflowClass) => this | undefined;
  /**
   * Registers a cleanup of the current step or tool call (#1341b), run **only if it is interrupted** —
   * `app.pause`, `app.stop`, `app.cancel`, its timeout, another instance taking its lease, or its
   * join dropping the branch (`InterruptReason.Dropped`) — and
   * never when it ends normally (use `try` / `finally` or `await using` for that). Cleanups run
   * awaited and one after another, the last registered first, bounded by
   * `executionLimits.shutdownTimeout`, before the step's frame closes —
   * so `executionContext` still reads inside them — and before the lease is released, an undo
   * starts, or a succeeded quorum/race moves to the next step; each gets the `InterruptReason`.
   * Execution-level reasons and `TimedOut` take precedence over `Dropped` if both occur
   * concurrently. One that throws is reported to `onInterruptCleanupError`
   * and logged; it neither stops the others nor fails the execution. A tool call's are dropped when
   * it ends normally. Refused inside `Idempotency.runOnce`.
   */
  declare readonly onInterrupted: (cleanup: InterruptCleanup) => void;
}
