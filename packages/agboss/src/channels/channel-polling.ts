import type { PauseChannel } from "../flow/runtime/pause-channel.js";
import type { ChannelSenderPoll } from "./channel-sender.js";
import { minutes, seconds, type Milliseconds } from "../units/index.js";

/**
 * How a channel's `poll()` is paced (#1492, decision 72): its `pollInterval` and the ceiling of its failure backoff, and
 * what a delay a channel names (`nextPollIn`) is held to. One module, so the first poll a `send` schedules, the next one
 * a `poll` schedules and the backoff of a failed one read the same numbers.
 */

/** The shortest `pollInterval`, and the shortest wait between two polls. */
export const MIN_POLL_INTERVAL: Milliseconds = seconds(5);

/** What a claim holds beyond the channel's call `timeout`: the time to write the poll's outcome. */
export const POLL_CLAIM_GRACE: Milliseconds = seconds(10);

/** The default ceiling of the failure backoff, as a multiple of `pollInterval`, and its floor. */
const DEFAULT_MAX_MULTIPLE = 4;
const DEFAULT_MAX_FLOOR: Milliseconds = minutes(10);

/** The default `maxPollInterval` of a channel polled every `interval`. */
export const defaultMaxPollInterval = (interval: Milliseconds): Milliseconds =>
  Math.max(interval * DEFAULT_MAX_MULTIPLE, DEFAULT_MAX_FLOOR) as Milliseconds;

/** How often a channel is polled and how far its failure backoff goes. */
export interface Pacing {
  readonly interval: Milliseconds;
  readonly max: Milliseconds;
}

/** A channel that is polled: its pacing and its `poll`, bound to it. */
export interface Polling extends Pacing {
  readonly channel: PauseChannel;
  readonly poll: (ask: ChannelSenderPoll) => Promise<unknown>;
}

/** The polling of a channel that has a `poll` and a `pollInterval`; `undefined`: none (a pause of an owner's target), or it is never polled. */
export function pollingOf(channel: PauseChannel | undefined): Polling | undefined {
  if (channel === undefined) return undefined;
  const { sender, pollInterval } = channel;
  if (typeof sender.poll !== "function" || pollInterval === undefined) return undefined;
  return {
    channel,
    interval: pollInterval,
    max: channel.maxPollInterval ?? defaultMaxPollInterval(pollInterval),
    poll: sender.poll.bind(sender),
  };
}

/** Whether a delay a channel named is a finite positive number of milliseconds (`Number.isFinite` is false for anything that is no number). */
export const isPollDelay = (value: unknown): value is Milliseconds =>
  Number.isFinite(value) && (value as number) > 0;

/** The wait before the next poll: what the channel named (held to the limits) or its `pollInterval`. */
export function pollDelayOf(polling: Pacing, named: Milliseconds | undefined): Milliseconds {
  const wanted = named ?? polling.interval;
  return Math.min(Math.max(wanted, MIN_POLL_INTERVAL), polling.max) as Milliseconds;
}

/** The wait after `failures` polls failed in a row (from 1): `pollInterval` doubled per further failure, up to the ceiling. */
export function backoffOf(polling: Pacing, failures: number): Milliseconds {
  const doublings = Math.max(failures - 1, 0);
  // a long run of failures never overflows the exponent into Infinity before the ceiling clamps it
  return Math.min(polling.interval * 2 ** Math.min(doublings, 30), polling.max) as Milliseconds;
}

/** When the first poll of a pause sent now is due: `nextPollIn`, else `pollInterval`; `undefined` for a channel never polled. */
export function firstPollAt(
  channel: PauseChannel | undefined,
  now: Date,
  nextPollIn?: unknown,
): Date | undefined {
  const polling = pollingOf(channel);
  if (polling === undefined) return undefined;
  const named = isPollDelay(nextPollIn) ? nextPollIn : undefined;
  return new Date(now.getTime() + pollDelayOf(polling, named));
}
