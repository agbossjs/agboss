import { ApplicationStoppingError } from "../core/errors.js";
import type { AgentExecutionOptions } from "../run/types.js";
import type { CallOptions } from "./types.js";
import type { TraceCallOptions } from "../tracing/trace-origin.js";
import { traceContextOf } from "../tracing/w3c-trace-context.js";
import type { TreeMoves } from "./tree-move-types.js";
import { threadMapKeyOf, type ThreadOfTenant } from "../infrastructure/in-memory-database.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { StepEntries, StepEntry } from "../flow/runtime/step-entries.js";
import { abortAll, counted, entered } from "./live-run-index.js";

/** A thread's key in the app (#261): its tenant and its id — the same id in two tenants is two threads. */
export type ThreadKey = ThreadOfTenant;

/** A tree's key in the app: its tenant and its root execution (#807: one A2A task). */
const treeKeyOf = (tree: ExecutionTree, threadId: string): string =>
  `${tree.tenantId}\u0000${tree.rootExecutionId}\u0000${threadId}`;

/** What a leg is tracked by: its thread, and its root execution when it moves a tree. */
export type TrackedLeg = ThreadKey & { readonly runId?: string };

/**
 * The runs in flight by thread — what `app.cancel(threadId)` aborts — and by tree, what a cancel
 * of one execution aborts (#807: `cancelExecution`, an A2A task's `CancelTask`).
 */
export class LiveRuns {
  readonly #runs = new Map<string, Set<AbortController>>();
  readonly #byTree = new Map<string, Set<AbortController>>();
  /** The latest cancel reason recorded by a local `abort(thread, reason)` (#1852). */
  readonly #cancelReasons = new Map<string, string>();
  /** The roots of the trees each thread moves here now (#909): what a local cancel marks. */
  readonly #rootsOf = new Map<string, Map<string, number>>();
  readonly #inFlight = new Set<Promise<unknown>>();
  /** Set once the app interrupts what still runs at its stop (#265 S51): later runs stop at once. */
  #interrupted: unknown;
  readonly #interruption = new AbortController();
  /** Set when the instance starts its stop (#367): aborted at the end of its shutdown timeout. */
  #stopDeadline: AbortSignal | undefined;
  /** The callers waiting for a run: rejected when the stop gives the run up (#954). */
  readonly #callers = new Set<(reason: ApplicationStoppingError) => void>();

  /** Runs `work` with a signal that `abort(thread)` or the caller's own signal aborts. */
  async track<T>(
    thread: TrackedLeg,
    caller: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    if (this.#interrupted !== undefined) controller.abort(this.#interrupted);
    const key = threadMapKeyOf(thread);
    const leave = [entered(this.#runs, key, controller)];
    if (thread.runId !== undefined) {
      const tree = { tenantId: thread.tenantId, rootExecutionId: thread.runId };
      leave.push(entered(this.#byTree, treeKeyOf(tree, thread.threadId), controller));
      leave.push(counted(this.#rootsOf, key, thread.runId));
    }
    const running = work(
      caller === undefined ? controller.signal : AbortSignal.any([caller, controller.signal]),
    );
    this.#inFlight.add(running);
    try {
      return await running;
    } finally {
      this.#inFlight.delete(running);
      for (const left of leave) left();
    }
  }

  /**
   * Tracks a tree's move under its lease as in flight until it ended — its lease released too
   * (#367): `settled()` waits for the release, not only for the pass.
   */
  async moving<T>(move: Promise<T>): Promise<T> {
    this.#inFlight.add(move);
    try {
      return await move;
    } finally {
      this.#inFlight.delete(move);
    }
  }

  /**
   * Resolves when every run and move in flight has finished, paused or failed — the ones that began
   * meanwhile too (graceful shutdown, #261).
   */
  async settled(): Promise<void> {
    while (this.#inFlight.size > 0) await Promise.allSettled([...this.#inFlight]);
  }

  /**
   * `settled()` for the close of the workflow's own app: once the instance is stopping, only up to
   * the end of its shutdown timeout (#923) — a run that waits for a store that never answers is
   * given up there (the instance's stop logs it).
   */
  async settledByStop(): Promise<void> {
    const deadline = this.#stopDeadline;
    if (deadline === undefined) return this.settled();
    await Promise.race([
      this.settled(),
      new Promise<void>((resolve) => {
        if (deadline.aborted) resolve();
        else
          deadline.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
      }),
    ]);
  }

  /**
   * The instance stops (#367): from now on a tree's lease is released only once the tree's running
   * step bodies returned, or `deadline` (the end of the shutdown timeout) aborted.
   */
  stopBy(deadline: AbortSignal): void {
    if (this.#stopDeadline !== undefined) return;
    this.#stopDeadline = deadline;
    // after the turn the end passes on: what settles on it (a lease release after the last body) is not given up
    deadline.addEventListener(
      "abort",
      () => {
        setImmediate(() => {
          const reason = abandonedOf();
          for (const give of [...this.#callers]) give(reason);
        });
      },
      { once: true },
    );
  }

  /** `moves` whose first and resumed runs a caller stops waiting for when the stop gives them up (#954). */
  abandonable(moves: TreeMoves): TreeMoves {
    return {
      first: (...call) => this.untilAbandoned(moves.first(...call)),
      resumed: (...call) => this.untilAbandoned(moves.resumed(...call)),
      recovered: (...call) => moves.recovered(...call),
      endIfEnding: (...call) => moves.endIfEnding(...call),
      expired: (...call) => moves.expired(...call),
      unpaused: (...call) => this.untilAbandoned(moves.unpaused(...call)),
    };
  }

  /**
   * What a caller awaits for its run (#954): the run's own outcome — or, when the stop's end
   * passes first, `ApplicationStoppingError`: the run is given up (it stays `running`, another
   * holder continues it) and its caller is never left waiting on a store that does not answer.
   * The run's late outcome is dropped.
   */
  untilAbandoned<T>(run: Promise<T>): Promise<T> {
    let abandon: (reason: ApplicationStoppingError) => void = () => undefined;
    const abandoned = new Promise<never>((_, reject) => {
      abandon = (reason) => {
        reject(reason);
      };
    });
    this.#callers.add(abandon);
    // Stryker disable next-line BlockStatement: only the set's memory: an abandon of a settled race rejects a promise nobody awaits
    return Promise.race([run, abandoned]).finally(() => {
      // Stryker disable next-line CallExpression: the same — the settled caller stays in the set until the instance is gone
      this.#callers.delete(abandon);
    });
  }

  /**
   * Before a tree's lease is released (#367, #1852): at once while the instance is not stopping;
   * when it is, once the tree's running step bodies and visits returned or its shutdown timeout
   * ended — returns the entries still open if the deadline fired first.
   */
  async stepsClosed(
    tree: ExecutionTree,
    steps: StepEntries | undefined,
  ): Promise<readonly StepEntry[]> {
    const deadline = this.#stopDeadline;
    if (steps === undefined || deadline === undefined) return [];
    const openBodies = await steps.closedOf(tree, deadline);
    const openVisits = await steps.visits.closedOf(tree, deadline);
    return [...openVisits, ...openBodies];
  }

  /** The reason the instance's shutdown deadline fired, if it has. */
  get stopReason(): unknown {
    return this.#stopDeadline?.aborted === true
      ? (this.#stopDeadline.reason as unknown)
      : undefined;
  }

  /** The instance's hard shutdown deadline (`shutdownTimeout`, #367); `undefined` until `close()`. */
  get stopDeadline(): AbortSignal | undefined {
    return this.#stopDeadline;
  }

  /**
   * Aborts every run in flight, and every later one, with `reason` (the shutdown timeout passed,
   * #265 S51): each stops without failing, releases its lease and stays `running` for recovery.
   */
  interrupt(reason: unknown): void {
    this.#interrupted ??= reason;
    if (!this.#interruption.signal.aborted) this.#interruption.abort(reason);
    for (const runs of this.#runs.values()) {
      for (const controller of runs) controller.abort(reason);
    }
  }

  /**
   * Aborted with the stop's reason once the app interrupts what still runs (#265 S51) — never by a
   * cancel: what an automatic undo stops on besides a lost lease (#340 PR 4).
   */
  get interruption(): AbortSignal {
    return this.#interruption.signal;
  }

  /**
   * The trees of `thread` a run of this instance moves now (#909): a local cancel writes each one's
   * durable mark before it aborts the runs.
   */
  treesOf(thread: ThreadKey): readonly ExecutionTree[] {
    const roots = this.#rootsOf.get(threadMapKeyOf(thread));
    return [...(roots?.keys() ?? [])].map((rootExecutionId) => ({
      tenantId: thread.tenantId,
      rootExecutionId,
    }));
  }

  /** Aborts the thread's runs in flight for the operator's `reason`; `false` when none is running. */
  abort(thread: ThreadKey, reason?: string): boolean {
    const key = threadMapKeyOf(thread);
    if (reason !== undefined && this.#runs.has(key)) this.#cancelReasons.set(key, reason);
    return abortAll(this.#runs.get(key), thread.threadId, reason);
  }

  /** The reason given to the latest local cancel of `thread`, if any (#1852). */
  cancelReasonOf(thread: ThreadKey): string | undefined {
    return this.#cancelReasons.get(threadMapKeyOf(thread));
  }

  /** Clears the stored local cancel reason once the pass has ended (#1852). */
  forgetCancelReason(thread: ThreadKey): void {
    this.#cancelReasons.delete(threadMapKeyOf(thread));
  }

  /**
   * Aborts the legs of one tree on its thread in flight here (#807) — its thread's other runs go
   * on, and so does a tree of that id on another thread (an id minted twice); `false` when none
   * is running here.
   */
  abortExecution(tree: ExecutionTree, threadId: string): boolean {
    return abortAll(this.#byTree.get(treeKeyOf(tree, threadId)), threadId);
  }
}

/** What a leg of a tree is moved with: the call's options, its owner (#261: `ownerId`). */
export interface TreeCall extends CallOptions {
  readonly ownerId?: string | undefined;
}

/** What `execute` / `resume` hand the run: the call's options with the tracked signal. */
export const runOptionsOf = (call: TreeCall, signal: AbortSignal): AgentExecutionOptions => ({
  signal,
  ownerId: call.ownerId,
  configurable: call.configurable,
  ...(call.onStream === undefined ? {} : { onStream: call.onStream }),
  ...traceOptionsOf(call),
});

/** The caller's trace context, validated, as the remote parent of the pass (#1611); an invalid one gives none. */
function traceOptionsOf(call: TraceCallOptions): Pick<AgentExecutionOptions, "traceOrigin"> {
  const parent = call.traceContext === undefined ? undefined : traceContextOf(call.traceContext);
  if (parent === undefined && call.isNextTurn !== true) return {};
  return {
    traceOrigin: { ...(parent === undefined ? {} : { parent }), isNextTurn: call.isNextTurn },
  };
}

/** What a caller whose run the stop gave up at its end is told (#954). */
const abandonedOf = (): ApplicationStoppingError =>
  new ApplicationStoppingError({
    message:
      "the app stopped before the execution ended and its store did not answer: the execution is given up — it stays running: the next take of its lease continues it (another instance, or this application once it starts again)",
  });

/** What `stopsOf` gives. */
interface RunStops {
  readonly settled: () => Promise<void>;
  readonly interrupt: (reason: unknown) => void;
  readonly interruption: AbortSignal;
}

/** How the application waits for the running executions of `live` and stops them (`BuiltApp`). */
export const stopsOf = (live: LiveRuns): RunStops => ({
  settled: () => live.settled(),
  interrupt: (reason) => {
    live.interrupt(reason);
  },
  interruption: live.interruption,
});
