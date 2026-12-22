import { isGraphBubbleUp } from "../../langchain-adapter/graph.js";
import { isExecutionCancelled } from "../../core/execution-cancelled.js";
import { extractRunContext } from "../../core/run-context.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { isHandedOver } from "../../app/handed-over.js";
import { holdReasonOf } from "../../app/hold-reason.js";
import { isPause } from "../../app/lease-stopped.js";

/**
 * #1700 — the failure a run had before an `Immediate` pause aborted it. A step's failure is written
 * to the checkpoint before the run ends (LangGraph's error write); that write renews the tree's lease
 * first, and the renewal's look finds the pause and aborts the run with it. The graph's stream races
 * its signal (`raceWithSignal` of `@langchain/core`): a rejection that comes after the abort is
 * dropped for the signal's reason, so the run rejects with the pause and its failure is lost — the
 * tree would park and `app.unpause` run the failed step again. Each graph node's rejection is kept
 * here, by the run it belongs to (its run context: a child's is its own), while the run's signal is
 * not aborted yet: the run's failure, which the pause did not cause.
 */

/** The first rejection of a node of each run, before its signal was aborted. */
const failures = new WeakMap<object, unknown>();

/** Keeps `error`, a node's rejection in the run `config` names, when it came before any abort. */
export function noteNodeFailure(
  config: RunnableConfig | undefined,
  runId: string,
  error: unknown,
): void {
  // a pause or a hand-over to the parent graph is no failure: LangGraph's own control flow
  if (isGraphBubbleUp(error)) return;
  const { run } = extractRunContext(config, runId);
  if (run.signal.aborted || failures.has(run)) return;
  failures.set(run, error);
}

/** `node`, its rejection kept (`noteNodeFailure`) before it reaches LangGraph. */
export const failureNoted =
  <TState extends { readonly runId: string }, TUpdate>(
    node: (state: TState, config?: RunnableConfig) => Promise<TUpdate>,
  ) =>
  async (state: TState, config?: RunnableConfig): Promise<TUpdate> => {
    try {
      return await node(state, config);
    } catch (error) {
      noteNodeFailure(config, state.runId, error);
      throw error;
    }
  };

/**
 * The failure the run of `config` (`runId`) had before a pause aborted it — what it ends with instead of
 * `error`, when `error` is that pause. `undefined` when `error` is no pause, or the run had no
 * failure of its own before it: a cancel, a stop, a hand-over or the framework's hold it met first
 * (they outrank a failure where they are found, as before #1700).
 */
export function failureBeforePauseOf(
  config: RunnableConfig | undefined,
  runId: string,
  error: unknown,
): unknown {
  // a config without a run context reads a new one, which kept nothing
  return failureBeforePauseIn(extractRunContext(config, runId).run, isPause(error));
}

/**
 * The failure `run` had before a pause aborted it, when `isPaused` (its caller found the pause: the
 * error it ended with, or the abort of its signal — a queued child's worker, #1700); else `undefined`.
 */
export function failureBeforePauseIn(run: object, isPaused: boolean): unknown {
  if (!isPaused) return undefined;
  const failure = failures.get(run);
  const isPlain =
    !isExecutionCancelled(failure) && !isHandedOver(failure) && holdReasonOf(failure) === undefined;
  return isPlain ? failure : undefined;
}
