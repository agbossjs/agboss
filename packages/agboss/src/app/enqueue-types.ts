import type { Milliseconds, Ttl } from "../units/index.js";
import type {
  ExecutionInputOf,
  ExecutionOptionOf,
  StartExecutionOf,
  StartTenantOf,
  TenantOptionOf,
} from "../flow/generated-types.js";
import type { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type { Class } from "../components/injection.js";
import type { PauseCallerOptions, ExecutionOptions, ResumeRequest } from "./types.js";
import type { TenantPointArgs } from "./tenant-args.js";

/**
 * What `app.enqueue` and `app.enqueueResume` take and answer (#1614, ADR-0045): a root execution accepted into the
 * durable root queue — answered at once, run by a worker — and a pause's answer recorded for a worker to continue.
 */

/** What `app.enqueue(Start, input, options)` takes besides the typed contexts: the run's identity, its deadline and its business key. */
export interface EnqueueOptions extends Pick<
  ExecutionOptions,
  "threadId" | "ownerId" | "tenant" | "execution" | "deadline"
> {
  /**
   * A business key (`KeyTextRule`, 1-200 characters): a retry of the same `(workflow, start, input)` under it answers the
   * first one's `executionId` with `deduplicated: true`; the same key with another input is `IdempotencyError.KeyConflict`.
   * A rejection does not mean that nothing was queued: retry under the same key until the call is answered.
   * Per `(tenantId, idempotencyKey)`, under `@DatabaseStorage({ idempotencySecret })` (#825).
   */
  readonly idempotencyKey?: string | undefined;
  /** How long the business key replays after the root was queued (default `hours(24)`, above the lease's 30 s) or `Ttl.Forever`. */
  readonly idempotencyTtl?: Milliseconds | Ttl.Forever | undefined;
}

/** What `app.enqueue(Start, input, options)` takes for a start: its application's contexts typed. */
export type EnqueueOptionsOf<TInstance> = Omit<EnqueueOptions, "tenant" | "execution"> &
  TenantOptionOf<TInstance> &
  ExecutionOptionOf<TInstance>;

/** The options argument of `app.enqueue`: required when the start's application declares contexts. */
export type EnqueueOptionsArgs<TInstance> = [
  StartTenantOf<TInstance> | StartExecutionOf<TInstance>,
] extends [never]
  ? [options?: EnqueueOptionsOf<TInstance>]
  : [options: EnqueueOptionsOf<TInstance>];

/** The root `app.enqueue` accepted: queued, not run. */
export interface EnqueuedExecution {
  readonly executionId: string;
  readonly threadId: string;
  readonly tenantId: string;
  /** The workflow whose start it is. */
  readonly workflow: string;
  readonly start: string;
  /** `queued` for a root just queued; on a replay (`deduplicated: true`) the first root's status as it is now (`cancelled`, `running`, `answered`, ...). */
  readonly status: ExecutionRecordStatus;
  readonly queuedAt: Date;
  /** `true`: the business key's earlier root is answered, nothing was queued. */
  readonly deduplicated: boolean;
}

/** The answer `app.enqueueResume` recorded: a worker continues the tree. */
export interface EnqueuedResume {
  readonly pauseId: string;
  readonly rootExecutionId: string;
  readonly threadId: string;
  readonly tenantId: string;
  readonly status: "recorded";
}

/** The calls of `App` that take work in and run none of it in this process (#1614): any role may make them. */
export interface EnqueueCommands<TApp> {
  /**
   * Accepts a root execution into the durable root queue and answers at once (#1614, ADR-0045): the input and the contexts are
   * checked and sealed, the inline files offloaded, the root queued — with an `idempotencyKey` once per `(tenant, key)`: the
   * same input answers the first one's ids with `deduplicated: true`, another is `IdempotencyError.KeyConflict` — its
   * thread and its `queued` record written, and a worker (`ExecutionRole.Worker` or `All`) claims and runs it. Takes no
   * lease and runs no step in this process: any role may call it.
   *
   * **When it rejects.** With an `idempotencyKey` a rejection does not mean that nothing was queued: a failure after the root was
   * saved (its thread's write, a lost answer) leaves a root that runs. Retry under the same key until the call is answered — it
   * answers that root, never a second one — or cancel it by the `threadId` the call named. `ExecutionError.ThreadOwnerMismatch`
   * and `ExecutionError.UnknownThread` (the id is a thread the caller may not use: another owner's, or not this workflow's) are
   * final: that root never runs, and its key is free for a retry on another thread. Without a key a rejection means that
   * nothing runs, with two exceptions. `StoreError.OutcomeUnknown` and `StoreError.CallTimeout`: the root is marked
   * cancelled unless it was accepted (`details.wasAccepted`), but one whose save lands late and that a worker starts before the
   * mark is written runs beside your retry: use a key where a second run costs. With `details.wasAccepted`, on
   * `StoreError.OutcomeUnknown` or on `ExecutionError.AlreadyTerminal`, with a key or without: this call stood still for so
   * long that its root was accepted and may have run. `AlreadyTerminal` knows that it has ended and is no longer kept, or that
   * a cancel withdrew it while the answer to its save was lost; `OutcomeUnknown` does not know what became of it. Do not repeat either: that could be a second execution.
   */
  enqueue<TStart extends Class>(
    start: TStart,
    input: ExecutionInputOf<InstanceType<TStart>>,
    ...options: EnqueueOptionsArgs<InstanceType<TStart>>
  ): Promise<EnqueuedExecution>;
  /**
   * Records an answer of a pause without moving its tree (#1614): the first phase of `app.resume` — who answers, the
   * decision validated, `Pending → Resolved` — and wakes the workers; a worker continues the tree. Takes no lease: any
   * role may call it, an `Ingress` one included.
   */
  enqueueResume(
    request: ResumeRequest,
    ...options: TenantPointArgs<TApp, PauseCallerOptions>
  ): Promise<EnqueuedResume>;
}
