import type { ServerResponse } from "node:http";
import type { Clock } from "../infrastructure/clock.js";
import { seconds } from "../units/index.js";

/**
 * The end of the framework's own resumable streams at a drain (#1617): `writeExecutionSse`, `executionSseResponse` and the A2A
 * streams. Each is closed whole, a retry hint its last frame, once the instance takes no new connection — its client goes on
 * from its last event on another instance —, so an open stream neither holds a drain to its deadline nor makes it one that was
 * cut short.
 */

/** The hint of when to come back: a client that lost its stream reconnects after a second. */
export const RETRY_FRAME = "retry: 1000\n\n";

/** How long a stream's client has to take what it was sent, from the drain on, before it is cut: it resumes from its last whole event. */
export const SSE_CLOSE_GRACE = seconds(1);

const drains = new WeakMap<object, AbortController>();

function drainOf(app: object): AbortController {
  const known = drains.get(app);
  if (known !== undefined) return known;
  const made = new AbortController();
  drains.set(app, made);
  return made;
}

/** Aborts when the streams of `app`, one instance, are to end. */
export const streamDrainOf = (app: object): AbortSignal => drainOf(app).signal;

/** Ends the open streams of `app`; one asked for from now on is opened and ended with the hint. */
export const drainStreams = (app: object): void => {
  drainOf(app).abort();
};

/** Calls `cut` once the drain began and `SSE_CLOSE_GRACE` has passed on the clock; the function returned lets go of the drain. */
export function afterDrainGrace(drain: AbortSignal, clock: Clock, cut: () => void): () => void {
  const began = (): void => {
    void clock.sleep(SSE_CLOSE_GRACE).then(cut);
  };
  if (drain.aborted) began();
  else drain.addEventListener("abort", began, { once: true });
  return () => {
    drain.removeEventListener("abort", began);
  };
}

/** Cuts a stream's response its client has not taken whole when the grace is over. */
export const cutAfterDrain = (
  drain: AbortSignal,
  clock: Clock,
  res: ServerResponse,
): (() => void) =>
  afterDrainGrace(drain, clock, () => {
    if (!res.writableFinished) res.destroy();
  });

/**
 * A stream asked for on `res`: during the drain it is opened and ended with the hint, `true`. Else it is the caller's, and cut
 * after the grace when it is only being opened as the drain begins, or its client does not take it.
 */
export function isEndedByDrain(drain: AbortSignal, clock: Clock, res: ServerResponse): boolean {
  if (drain.aborted) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(RETRY_FRAME);
    return true;
  }
  res.once("close", cutAfterDrain(drain, clock, res));
  return false;
}
