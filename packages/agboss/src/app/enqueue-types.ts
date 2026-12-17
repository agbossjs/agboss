import type { Milliseconds, Ttl } from "../units/index.js";
import type {
  ExecutionOptionOf,
  StartExecutionOf,
  StartTenantOf,
  TenantOptionOf,
} from "../flow/generated-types.js";
import type { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type { ExecutionOptions } from "./types.js";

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
  readonly status: ExecutionRecordStatus.Queued;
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
