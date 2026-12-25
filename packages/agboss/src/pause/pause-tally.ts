import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { ChannelKind, ChannelOutcome } from "../metrics/channel-metric-specs.js";

/** One outbound call to a `@Channel` that ended (#1612): which channel, what it was asked, how it ended, how long it took. */
export interface ChannelDeliveryReport {
  readonly channel: string;
  readonly kind: ChannelKind;
  readonly outcome: ChannelOutcome;
  readonly seconds: number;
}

/**
 * Where a pause's applied changes are counted (#943): the instance that applied a change tells its
 * tally, once, after the store returned the changed record — so a change another instance won, or a
 * re-entry that changed nothing, counts nowhere. Implementations never throw and never read an id,
 * a tenant or a question: only the workflow, the channel's name and the close's reason.
 */
export interface PauseTally {
  /** The pause's channel was asked (`markSent`); a re-entry of a sent pause is not told. */
  opened(pause: PauseRecord): void;
  /** `pause` is the record a close returned: answered, expired, cancelled, withdrawn, tree ended. */
  closed(pause: PauseRecord): void;
  /** `pause` is the record a deadline change (an extension) returned. */
  timeoutChanged(pause: PauseRecord): void;
  /** `pause` is the replacement a reassignment made: the open pause moved to another assignee. */
  reassigned(pause: PauseRecord): void;
  /** `pause` is the record `closeUntaken` returned: an answer no step took. */
  answerNotTaken(pause: PauseRecord): void;
  /** A poll of the pause's channel failed (a throw, a timeout, a bad outcome; #1492): it is retried with a growing pause. */
  pollFailed(pause: PauseRecord): void;
  /** A call to a channel — an ask, a notice, a poll — ended (#1612). */
  delivered(report: ChannelDeliveryReport): void;
}

/** The tally of a seam, when the application counts (a meter provider was given). */
export const pauseTallyOf = (
  seam: { readonly notices?: { readonly tally?: PauseTally | undefined } | undefined } | undefined,
): PauseTally | undefined => seam?.notices?.tally;

/** One tally that tells each of `tallies` (#1664: an instance's metrics and its reflection rollups), whichever changes each counts. */
export const talliesOf = (tallies: readonly Partial<PauseTally>[]): PauseTally => ({
  opened: (pause) => {
    for (const one of tallies) one.opened?.(pause);
  },
  closed: (pause) => {
    for (const one of tallies) one.closed?.(pause);
  },
  timeoutChanged: (pause) => {
    for (const one of tallies) one.timeoutChanged?.(pause);
  },
  reassigned: (pause) => {
    for (const one of tallies) one.reassigned?.(pause);
  },
  answerNotTaken: (pause) => {
    for (const one of tallies) one.answerNotTaken?.(pause);
  },
  pollFailed: (pause) => {
    for (const one of tallies) one.pollFailed?.(pause);
  },
  delivered: (report) => {
    for (const one of tallies) one.delivered?.(report);
  },
});
