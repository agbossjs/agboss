import { shownValueOf } from "../core/shown-value.js";
import type { Milliseconds } from "../units/index.js";

/**
 * The execution stream's retentions (#1613, `retention.executionStream` and `retention.maxStreamEventsPerTree`): what is
 * besides a duration, the range of the ring buffer, and what is wrong with each.
 */

/**
 * What `retention.executionStream` says besides a duration (#1613): the stream of a tree is removed as the tree ends
 * (after the readers that follow it drained its end), never kept. Not `0` and not `Ttl.None`: every other retention is a positive duration.
 */
export enum StreamRetention {
  /** The stream is removed when its tree ends. */
  WhenTreeEnds = "when-tree-ends",
}

/** The most events one tree's stream keeps, and the fewest it may be asked to (`retention.maxStreamEventsPerTree`). */
export const STREAM_EVENTS_RANGE = { least: 100, most: 100_000 } as const;

/** The ring buffer's default. */
export const DEFAULT_STREAM_EVENTS = 10_000;

/** `retention.executionStream` as the options give it. */
export type ExecutionStreamRetention = Milliseconds | StreamRetention;

/** Whether `value` is a whole number (never a text or a fraction). */
const isWhole = (value: unknown): value is number => Number.isInteger(value);

/** What is wrong with `retention.executionStream` or `.maxStreamEventsPerTree` (a duration is checked by the caller's own rule), or `undefined`. */
export function streamRetentionProblem(
  field: "executionStream" | "maxStreamEventsPerTree",
  value: unknown,
  durationProblem: (value: unknown) => string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  if (field === "executionStream")
    return value === StreamRetention.WhenTreeEnds ? undefined : durationProblem(value);
  const { least, most } = STREAM_EVENTS_RANGE;
  if (isWhole(value) && value >= least && value <= most) return undefined;
  return `is ${shownValueOf(value)}, not a whole number from ${String(least)} to ${String(most)}`;
}

/** Whether `field` is one of the stream's two. */
export const isStreamField = (
  field: string,
): field is "executionStream" | "maxStreamEventsPerTree" =>
  field === "executionStream" || field === "maxStreamEventsPerTree";

/** `retention.executionStream` and `.maxStreamEventsPerTree` of the options, with the default of the ring buffer filled in. */
export const streamRetentionOf = (given: {
  readonly executionStream?: ExecutionStreamRetention | undefined;
  readonly maxStreamEventsPerTree?: number | undefined;
}): {
  readonly executionStream?: ExecutionStreamRetention;
  readonly maxStreamEventsPerTree: number;
} => ({
  ...(given.executionStream === undefined ? {} : { executionStream: given.executionStream }),
  maxStreamEventsPerTree: given.maxStreamEventsPerTree ?? DEFAULT_STREAM_EVENTS,
});
