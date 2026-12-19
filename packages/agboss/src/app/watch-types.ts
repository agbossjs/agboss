import type {
  ExecutionStreamView,
  SequencedExecutionEvent,
} from "../infrastructure/execution-stream.repository.js";
import type { SimulateCommands } from "./simulate-types.js";
import type { SteerCommands } from "./steer-types.js";
import type { TenantPointArgs } from "./tenant-args.js";

/** What `app.watchExecution` reads (#1613). */
export interface WatchExecutionOptions {
  /** Yield the events strictly after this sequence (`0`, the whole buffer, by default). */
  readonly afterSequence?: number | undefined;
  /** The thread's owner: the `"client"` view of a thread that has one is for it alone. */
  readonly ownerId?: string | undefined;
  /** `"client"` (the chat-safe events) or `"operator"` (all of them, the default). */
  readonly view?: ExecutionStreamView | undefined;
  /** `false`: drain what is buffered and return, without waiting for the tree's end (default `true`). */
  readonly follow?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** `app.watchExecution` (#1613). */
export interface WatchCommands<TApp> {
  /**
   * The stream of one execution tree (#1613): its events — text deltas, tool calls, steps, pauses, lease takeovers,
   * the end — from the cursor on, read from the stream store, so on any instance: a browser that reconnects to
   * another replica, a tree another pod runs, one a lease takeover moved. Each event carries its `sequence`; a reader
   * resumes from the last it saw (`afterSequence`). `view: "client"` is the chat-safe projection (the owner's:
   * `ownerId`, `ExecutionError.ThreadOwnerMismatch` otherwise), `"operator"` (the default) the whole timeline. A cursor
   * older than the ring buffer gets a `cursor-expired` event first. It ends with the tree's end, or at once
   * with what is buffered when `follow` is `false`, or when `signal` aborts. Another tenant's or an unknown root →
   * `ExecutionError.UnknownExecution`; an erased tree → `ExecutionError.Erased`, also while it is watched.
   */
  watchExecution(
    rootExecutionId: string,
    ...options: TenantPointArgs<TApp, WatchExecutionOptions>
  ): AsyncIterable<SequencedExecutionEvent>;
}

/** What an operator does to an execution tree by its id: steer it (#1529), watch its stream (#1613), simulate it. */
export type OperatorCommands<TApp> = SteerCommands<TApp> & WatchCommands<TApp> & SimulateCommands;
