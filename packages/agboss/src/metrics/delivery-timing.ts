import type { Clock } from "../infrastructure/clock.js";
import type { ChannelKind, ChannelOutcome } from "./channel-metric-specs.js";
import type { PauseTally } from "../pause/pause-tally.js";

/**
 * A call to a `@Channel` timed and counted (#1612): on the instance's clock, told to the tally once —
 * what the call returned, or why it threw. The call's result and its error are the caller's, untouched;
 * a call the instance's own stop aborted is no delivery outcome and is not counted.
 */

/** What a call to a channel is about: its name and what it was asked. */
export interface DeliveryAbout {
  readonly channel: string;
  readonly kind: ChannelKind;
}

/** Whether `error` — or its cause — is a timeout of the channel's own bound (a `NoticeTimeoutError`). */
function isTimeout(error: unknown): boolean {
  for (let cause = error, depth = 0; cause instanceof Error && depth < 5; depth++) {
    if (cause.name === "NoticeTimeoutError") return true;
    cause = cause.cause;
  }
  return false;
}

/** `run`, timed; `outcomeOf` says how a value that came back counts. */
export async function timedDelivery<TValue>(
  tally: PauseTally | undefined,
  clock: Clock,
  about: DeliveryAbout,
  run: () => Promise<TValue>,
  outcomeOf: (value: TValue) => ChannelOutcome,
  stopped?: AbortSignal,
): Promise<TValue> {
  if (tally === undefined) return run();
  const startedAt = clock.monotonicNow();
  const told = (outcome: ChannelOutcome): void => {
    tally.delivered({
      ...about,
      outcome,
      seconds: Math.max(0, clock.monotonicNow() - startedAt) / 1000,
    });
  };
  let value: TValue;
  try {
    value = await run();
  } catch (error) {
    if (stopped?.aborted !== true) told(isTimeout(error) ? "timed-out" : "failed");
    throw error;
  }
  told(outcomeOf(value));
  return value;
}
