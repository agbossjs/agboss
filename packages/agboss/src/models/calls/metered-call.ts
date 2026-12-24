import type { CallMeters } from "../../metrics/call-meters.js";
import type { ModelOperation, ModelOutcome } from "../../metrics/model-metric-specs.js";
import { outcomeOfFailure } from "./call-outcome.js";
import { currentOperation } from "./operation-scope.js";

/**
 * A model call timed and counted (#1612), whatever carries it: a chat model's `_generate` or
 * `_streamResponseChunks`, a decision, an embeddings batch. The provider and model are those that serve
 * it — a fallback hop is its own chat model, so its own call —; the duration is the call's whole
 * latency on the instance's monotonic clock; the call's result and its error are the caller's, untouched.
 */

/** Who serves the call, and what it is for (read off the step when not said). */
export interface CallAbout {
  readonly provider: string;
  readonly model: string;
  readonly operation?: ModelOperation;
}

/** The moment a call's first content arrived, told by the code that reads the stream. */
export interface CallProbe {
  firstContent(): void;
}

/** One call being counted: `done` tells how it ended, once. */
export interface CountedCall extends CallProbe {
  succeeded(): void;
  failed(error: unknown): void;
}

/** Starts counting a call: the clock is read now, the outcome when `succeeded` or `failed` is told. */
export function countedCall(
  meters: CallMeters,
  about: CallAbout,
  signal?: AbortSignal,
): CountedCall {
  const { clock } = meters;
  const operation = about.operation ?? currentOperation();
  const startedAt = clock.monotonicNow();
  let firstAt: number | undefined;
  let isTold = false;
  const told = (outcome: ModelOutcome): void => {
    if (isTold) return;
    isTold = true;
    const endedAt = clock.monotonicNow();
    meters.models.call({
      provider: about.provider,
      model: about.model,
      operation,
      outcome,
      seconds: Math.max(0, endedAt - startedAt) / 1000,
      ttftSeconds: firstAt === undefined ? undefined : Math.max(0, firstAt - startedAt) / 1000,
    });
  };
  return {
    firstContent: () => {
      firstAt ??= clock.monotonicNow();
    },
    succeeded: () => {
      told("succeeded");
    },
    failed: (error) => {
      told(outcomeOfFailure(error, signal));
    },
  };
}

/** `run` as one counted call; `signal` is the caller's own, whose abort makes a failure a cancel. */
export async function measuredCall<TResult>(
  meters: CallMeters,
  about: CallAbout,
  run: () => Promise<TResult>,
  signal?: AbortSignal,
): Promise<TResult> {
  const call = countedCall(meters, about, signal);
  try {
    const result = await run();
    call.succeeded();
    return result;
  } catch (error) {
    call.failed(error);
    throw error;
  }
}
