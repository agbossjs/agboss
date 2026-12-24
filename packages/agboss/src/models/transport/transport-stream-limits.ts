import { timeoutError, timeoutOn, type Clock } from "../../infrastructure/clock.js";
import type { Milliseconds } from "../../units/index.js";
import { StreamTooLongError } from "../calls/event-stream-guard.js";
import { untilAborted } from "../calls/per-attempt.js";
import type { CircuitBreaker } from "../circuit-breaker.js";

/** What a streamed call's waits and end run under. */
export interface StreamLimits {
  readonly provider: string;
  /** The clock's monotonic time at the attempt's start: the stream's `maxStreamDuration` counts from it. */
  readonly startedAt?: number;
  readonly clock: Clock;
  /** The provider's `timeout`: the longest wait for a chunk, and for the result after the last one. */
  readonly timeout: Milliseconds;
  /** The provider's `maxStreamDuration` (#1462): the whole stream's ceiling from `startedAt`, whatever chunks keep coming. */
  readonly maxStreamDuration: Milliseconds;
  readonly breaker: Pick<CircuitBreaker, "recordSuccess" | "recordFailure"> | undefined;
}

const nothing = (): void => undefined;

const streamTooLong = (limit: Milliseconds) => (): Error => new StreamTooLongError(limit);

/** `work`, ended by the provider's timeout on the clock and by `caller` (the call's own signal). */
export async function within<T>(
  work: Promise<T>,
  limits: StreamLimits,
  caller: AbortSignal | undefined,
): Promise<T> {
  work.catch(nothing); // an already aborted caller never reads it: its late failure is not unhandled
  const totalLeft =
    limits.startedAt === undefined
      ? Infinity
      : limits.maxStreamDuration - (limits.clock.monotonicNow() - limits.startedAt);
  const isTooLong = totalLeft <= limits.timeout;
  const timer = timeoutOn(
    limits.clock,
    Math.max(0, Math.min(limits.timeout, totalLeft)) as Milliseconds,
    isTooLong ? streamTooLong(limits.maxStreamDuration) : timeoutError,
  );
  const signals = [timer.signal, ...(caller === undefined ? [] : [caller])];
  try {
    return await untilAborted(work, AbortSignal.any(signals));
  } finally {
    timer.release();
  }
}
