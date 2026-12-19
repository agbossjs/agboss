import { currentFrame } from "../flow/context/frame.js";
import type { CallMeters } from "../metrics/call-meters.js";
import type { RagMode } from "../metrics/rag-metric-specs.js";

/**
 * A retrieval or a reranking timed and counted (#1612) on the meters of the instance whose step makes
 * it — read off the current frame; none (no `meterProvider`, no frame) counts nothing. Durations are on
 * the instance's monotonic clock; the call's result and its error are the caller's, untouched.
 */

const metersOfFrame = (): CallMeters | undefined => currentFrame()?.execution.observer?.meters;

/** Runs `run`, and tells `told` the seconds it took (on the meters' clock) and its result or failure. */
async function timed<TValue>(
  run: () => Promise<TValue>,
  told: (meters: CallMeters, seconds: number, value: TValue | undefined) => void,
): Promise<TValue> {
  const meters = metersOfFrame();
  if (meters === undefined) return run();
  const startedAt = meters.clock.monotonicNow();
  const seconds = (): number => Math.max(0, meters.clock.monotonicNow() - startedAt) / 1000;
  try {
    const value = await run();
    told(meters, seconds(), value);
    return value;
  } catch (error) {
    told(meters, seconds(), undefined);
    throw error;
  }
}

/** A read of a `@Rag`'s source (lexical, dense or hybrid) as one counted retrieval. */
export function meteredRetrieval<TRetrieval extends { readonly results: readonly unknown[] }>(
  about: { readonly rag: string; readonly mode: RagMode },
  run: () => Promise<TRetrieval>,
): Promise<TRetrieval> {
  return timed(run, (meters, seconds, value) => {
    meters.rag.retrieval({
      ...about,
      results: value?.results.length ?? 0,
      failed: value === undefined,
      seconds,
    });
  });
}

/** A reranker run as one counted rerank; `outcomeOf` says how a value that came back counts. */
export function meteredRerank<TValue>(
  about: { readonly rag: string; readonly reranker: string },
  run: () => Promise<TValue>,
  outcomeOf: (value: TValue) => "reranked" | "fell-back" | "failed",
): Promise<TValue> {
  return timed(run, (meters, seconds, value) => {
    meters.rag.rerank({
      ...about,
      outcome: value === undefined ? "failed" : outcomeOf(value),
      seconds,
    });
  });
}
