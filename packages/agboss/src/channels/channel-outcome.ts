import type { PauseOutputOf } from "../flow/generated-types.js";
import type { Milliseconds } from "../units/index.js";

/**
 * What a channel's `send` says happens next (#267): the execution waits for a reply, or the
 * answer is given now. No channel resumes the application itself, and nothing waits in memory.
 */

/** The two outcomes of `send`. */
export enum ChannelOutcomeKind {
  /** The execution pauses and is saved until the reply resumes it. */
  AwaitReply = "await-reply",
  /** The answer is given now: the step goes on with no pause. */
  Decided = "decided",
}

/** The execution pauses until the reply. */
export interface AwaitReplyOutcome {
  readonly kind: ChannelOutcomeKind.AwaitReply;
  /**
   * The id the channel's own system gave the pause (a Jira key, a ticket number): kept on the pause
   * as `externalRef`, and in its chain of custody, so a later `onPauseReassigned` and a listing say it.
   */
  readonly externalRef?: string;
  /**
   * When the channel's `poll()` is next due, counted from now (#1492): a channel with `pollInterval` is polled that
   * long after its `send` or `poll` returned, unless it says otherwise here — held in `[seconds(5), maxPollInterval]`.
   * Ignored by a channel that has no `poll`.
   */
  readonly nextPollIn?: Milliseconds;
}

/** The answer given now (validated against the target's output DTO like a reply). */
export interface DecidedOutcome<TDecision> {
  readonly kind: ChannelOutcomeKind.Decided;
  readonly decision: TDecision;
}

/** What `send` of a channel of `TTarget` returns: `ChannelOutcome.awaitReply()` or `.decided(…)`. */
export type ChannelOutcome<TTarget> = AwaitReplyOutcome | DecidedOutcome<PauseOutputOf<TTarget>>;

const AWAIT_REPLY: AwaitReplyOutcome = Object.freeze({ kind: ChannelOutcomeKind.AwaitReply });

export const ChannelOutcome = {
  /**
   * The execution pauses and is saved until the reply. `externalRef` is what the channel's own
   * system calls the pause (a key's text): the framework keeps it with the pause. `nextPollIn` (#1492) says
   * when the channel's `poll()` is next due, from now.
   */
  awaitReply(options?: {
    readonly externalRef?: string;
    readonly nextPollIn?: Milliseconds;
  }): AwaitReplyOutcome {
    if (
      options === undefined ||
      (options.externalRef === undefined && options.nextPollIn === undefined)
    )
      return AWAIT_REPLY;
    return Object.freeze({
      kind: ChannelOutcomeKind.AwaitReply,
      ...(options.externalRef === undefined ? {} : { externalRef: options.externalRef }),
      ...(options.nextPollIn === undefined ? {} : { nextPollIn: options.nextPollIn }),
    });
  },
  /** The answer is given now (a rule-based channel, a test channel): no pause. */
  decided<TDecision>(decision: TDecision): DecidedOutcome<TDecision> {
    return { kind: ChannelOutcomeKind.Decided, decision };
  },
} as const;

/** Whether a value `send` returned is a channel outcome (a project channel is checked at run time). */
export function isChannelOutcome(value: unknown): value is ChannelOutcome<unknown> {
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  if (value.kind === ChannelOutcomeKind.AwaitReply) return true;
  return value.kind === ChannelOutcomeKind.Decided && "decision" in value;
}
