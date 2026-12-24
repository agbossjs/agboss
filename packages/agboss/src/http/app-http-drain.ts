import { ConfigError } from "../core/error-families/config-errors.js";
import type { Clock } from "../infrastructure/clock.js";
import { ms, seconds, type Milliseconds } from "../units/index.js";
import { checkedTimer, MAX_TIMEOUT } from "../units/timer-limits.js";
import type { RouteTable } from "./app-http-routes.js";
import type { AppHttpOptions } from "./app-http-types.js";

/**
 * How long the HTTP part of a stop takes at most (`drainTimeout`, #1617) when the options name none. `app.close` begins
 * after it with the whole of its own timeout, so a platform's grace period is at least the two together: `agboss deploy
 * generate` and `check` count with this very constant.
 */
export const DEFAULT_DRAIN_TIMEOUT: Milliseconds = seconds(10);

/** The two parts of `drainTimeout`: the wait of `preStopDrainDelay`, and what it leaves the requests in flight. */
export interface DrainPlan {
  readonly preStop: Milliseconds;
  readonly requests: Milliseconds;
}

/**
 * The parts of the drain, checked when the adapter is made: a `preStopDrainDelay` that leaves the requests nothing of
 * `drainTimeout` is a `ConfigError.Option` — `drainTimeout` bounds the two together.
 */
export function drainPlanOf(
  options: Pick<AppHttpOptions, "drainTimeout" | "preStopDrainDelay">,
): DrainPlan {
  const whole = checkedTimer(
    "drainTimeout",
    options.drainTimeout ?? DEFAULT_DRAIN_TIMEOUT,
    MAX_TIMEOUT,
  );
  const preStop = checkedTimer(
    "preStopDrainDelay",
    options.preStopDrainDelay ?? 0,
    MAX_TIMEOUT,
  );
  if (preStop > 0 && preStop >= whole)
    throw new ConfigError.Option({
      message: `[http.drain-timeout-too-short] preStopDrainDelay is ${String(preStop)} ms and drainTimeout, which bounds it and the requests in flight together, is ${String(whole)} ms: nothing is left for the requests — set a longer drainTimeout`,
    });
  return { preStop, requests: ms(whole - preStop) };
}

/** The one deadline of a drain: every wait of it ends there, and at `cut()`. */
export interface DrainDeadline {
  /** Whether `work` finished in time; `false` once the deadline has passed. */
  readonly within: (work: Promise<unknown>) => Promise<boolean>;
  /** Ends it now: what waits on it stops waiting, and its timer is gone. */
  readonly cut: () => void;
}

export function deadlineOf(clock: Clock, timeout: Milliseconds): DrainDeadline {
  const stop = new AbortController();
  const over = clock.sleep(timeout, stop.signal).then(() => false);
  return {
    within: (work) => Promise.race([work.then(() => true), over]),
    cut: () => {
      stop.abort();
    },
  };
}

/** What a drain waits for. */
export interface DrainParts {
  readonly inFlight: ReadonlySet<Promise<void>>;
  /** How many requests have begun so far. */
  readonly begun: () => number;
  readonly settled: RouteTable["settled"];
  readonly failed: (error: unknown) => void;
}

/**
 * The requests in flight, then the mounts' `settled()`, until a whole pass over the hooks ends with no request begun since it
 * started: one that began meanwhile may have left background work with a mount whose hook had already answered.
 */
export async function idle({
  inFlight,
  begun,
  settled,
  failed,
}: DrainParts): Promise<void> {
  let before: number;
  do {
    await Promise.all([...inFlight]);
    before = begun();
    // async: a hook that throws is one that rejects
    const results = await Promise.allSettled(
      settled.map(async (hook) => hook()),
    );
    for (const result of results)
      if (result.status === "rejected") failed(result.reason);
  } while (inFlight.size > 0 || begun() !== before);
}
