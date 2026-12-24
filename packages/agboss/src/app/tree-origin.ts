import type { ExecutionStateType } from "../flow/runtime/state.js";
import { runConfig } from "../run/paused.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { AppDeps } from "./app-deps.js";
import { startedContextsOf } from "./recorded-state.js";
import type { ObservedExecution } from "./run-events.js";
import { unsealErrorOf } from "./hold-reason.js";

/**
 * A trusted mesh request's origin on the later legs of its execution (#398 PR 2b, S5): a resume or a
 * recovery names the tree by its records only, so its execution events would lack the `origin` its
 * first leg carried — it is read from the root's checkpointed contexts, where the first leg kept it, with the
 * contexts themselves: what the events of these legs hide the `sensitive` values by.
 */
export async function withTreeOrigin<TState extends ObservedExecution>(
  deps: AppDeps,
  state: TState,
): Promise<TState> {
  try {
    const snapshot = await readingGraphOf(deps).getState(runConfig(state.runId, state.tenantId));
    // LangGraph boundary: a checkpoint's values are the flow's own state
    const contexts = startedContextsOf(snapshot.values as Partial<ExecutionStateType>);
    if (contexts === undefined) return state;
    const origin = contexts.mesh?.trusted?.origin;
    return { ...state, contexts, ...(origin === undefined ? {} : { origin }) };
  } catch (error) {
    // a checkpoint no key opens (#1401) holds the tree later (#1458): its events lack the origin, nothing more
    if (unsealErrorOf(error) !== undefined) return state;
    throw error;
  }
}

/**
 * The state with the contexts its events hide `sensitive` values by, where a move found the tree by its record only: read when a
 * context declares such a field, and never a reason to fail. Without them the events tell no text.
 */
export async function withKnownContexts<TState extends ObservedExecution>(
  deps: AppDeps,
  state: TState,
): Promise<TState> {
  if (state.contexts !== undefined || deps.pii?.hasSensitiveContexts !== true) return state;
  return withTreeOrigin(deps, state).then(
    ({ contexts }) => ({ ...state, contexts }),
    () => state,
  );
}
