import type { PauseActor } from "../channels/pause-contexts.js";
import type { Class } from "../components/injection.js";
import type { HasTenantContext, TenantIdOption } from "./tenant-args.js";

/**
 * What `app.steer` takes and gives (#1529): an operator's directive to a paused or running execution, read by
 * its next `@Agent` model call — or by the one agent it names — as a trusted `<system-reminder>`. Recorded
 * with who gave it (the status history and the execution history, under the actor write guard, #1471),
 * never in a checkpoint or a prompt.
 */

/** `app.steer(threadId, { actor, instruction, agent?, unpause? })`. */
export interface SteerOptions {
  readonly tenantId?: string;
  /** The thread's owner, when the thread has one: only that owner may steer it (as `app.pause`). */
  readonly ownerId?: string;
  /** Who steers: required, a key's text (`{ id, orgId? }`); recorded, indexed and anonymisable, never shown to a model. */
  readonly actor: PauseActor;
  /** What the agent is told: non-empty free text, masked by the workflow's PII policy where it is kept. */
  readonly instruction: string;
  /**
   * The `@Agent` it is for — its class or its component name; absent: the next agent of the tree. A directive
   * for an agent that never runs again is never delivered to another: the tree's end records it as
   * `steer-missed-target-agent`.
   */
  readonly agent?: Class | string;
  /** Lifts the thread's `app.pause` once the directive is durable: the tree continues and its next agent reads it. */
  readonly unpause?: boolean;
}

/** What `app.steer` gives back. */
export interface SteerOutput {
  /** The root execution the directive was recorded on. */
  readonly executionId: string;
  /** The directive's id: what the status history, the execution history, the logs and the events name. */
  readonly steerId: string;
  /** Whether this call lifted an operator's pause (`unpause: true` on an externally paused thread). */
  readonly unpaused: boolean;
}

/**
 * The options of `app.steer`: required (an actor and an instruction always are), with a `tenantId` once the
 * application declares a `tenantContext`.
 */
export type SteerArgs<TApp> =
  HasTenantContext<TApp> extends false
    ? [options: SteerOptions]
    : [options: SteerOptions & TenantIdOption];

/** `app.steer` (#1529). */
export interface SteerCommands<TApp> {
  /**
   * Records an operator's directive on the thread's live execution (#1529) — paused (`app.pause`, a
   * `@ToolApproval`, an `@ExternalTask`) or running, on any instance: the next `@Agent` model call of the
   * tree reads it once as a trusted `<system-reminder>` (or only `agent`, when named), nothing earlier runs
   * again and no checkpoint is touched. At most one is pending: a second replaces an unread first
   * (`steer-superseded`). `unpause: true` then lifts `app.pause`. Refused with nothing written: no `actor`
   * or an empty instruction (`ValidationError.DtoInvalid`), an unknown agent, a thread that ended, another
   * owner's thread, a tree being cancelled or stopped (`ExecutionError.AlreadyTerminal`), held
   * (`ExecutionError.Held`), erased (`ExecutionError.Erased`) or blocked by an erasure (`ErasureInProgressError`).
   */
  steer(threadId: string, ...options: SteerArgs<TApp>): Promise<SteerOutput>;
}
