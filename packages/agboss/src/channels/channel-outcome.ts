import type { PauseOutputOf } from "../flow/generated-types.js";
import type { Milliseconds } from "../units/index.js";
import type { PauseActor } from "./pause-contexts.js";

/**
 * What a channel's `send` says happens next (#267): the execution waits for a reply, or the
 * answer is given now. No channel resumes the application itself, and nothing waits in memory.
 * A channel's `poll` (#1492) says the same, or that a person's free-text reply came (#1520).
 */

/** The outcomes of `send` and `poll`. */
export enum ChannelOutcomeKind {
  /** The execution pauses and is saved until the reply resumes it. */
  AwaitReply = "await-reply",
  /** The answer is given now: the step goes on with no pause. */
  Decided = "decided",
  /** A free-text reply came (#1520): read by the pause's `@ChannelInterpreter`. `poll` only. */
  Replied = "replied",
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

/**
 * Who answered a pause, as the channel's own system verified it (#1520): what `poll` found a person did (a GitHub
 * comment's author, a Slack button's user). Checked as the pause's respondent, its target's `permitAnswer` asked,
 * kept only in the pause's own actor-indexed records — never in the audit log, an approval's `by` or a prompt.
 */
export interface ChannelOutcomeOptions {
  /** Absent (the default): no person answered — a CI run, a batch job. Ignored on an outcome `send` returns. */
  readonly actor?: PauseActor;
  /**
   * Opaque id of the external candidate this outcome came from (a GitHub comment id, `"24819201"`): `1..256` printable
   * non-whitespace ASCII characters, never free text (#1569). When the core refuses the candidate, the id is kept on the
   * pause and handed back on later polls as `ask.refusedCandidateIds`. Ignored on an outcome `send` returns.
   */
  readonly candidateId?: string;
}

/** The answer given now (validated against the target's output DTO like a reply). */
export interface DecidedOutcome<TDecision> {
  readonly kind: ChannelOutcomeKind.Decided;
  readonly decision: TDecision;
  /** Who gave it, as `poll` found it (#1520); absent: no person. */
  readonly actor?: PauseActor;
  /** The candidate it came from (#1569); absent: none named. */
  readonly candidateId?: string;
}

/** A person's free-text reply `poll` found (#1520): read by the pause's `@ChannelInterpreter`, as `app.resume({ reply })`. */
export interface RepliedOutcome {
  readonly kind: ChannelOutcomeKind.Replied;
  /** The person's text, as the vendor gave it. */
  readonly reply: string;
  /** Who wrote it, as the channel's system verified it; absent: no person. */
  readonly actor?: PauseActor;
  /** The candidate it came from (#1569); absent: none named. */
  readonly candidateId?: string;
}

/** What `send` of a channel of `TTarget` returns: `ChannelOutcome.awaitReply()` or `.decided(…)`. */
export type ChannelOutcome<TTarget> = AwaitReplyOutcome | DecidedOutcome<PauseOutputOf<TTarget>>;

/** What `poll` of a channel of `TTarget` returns (#1520): a `send` outcome, or `ChannelOutcome.replied(…)`. */
export type ChannelPollOutcome<TTarget> = ChannelOutcome<TTarget> | RepliedOutcome;

const AWAIT_REPLY: AwaitReplyOutcome = Object.freeze({ kind: ChannelOutcomeKind.AwaitReply });

/** `{ actor }` and `{ candidateId }` when given, nothing otherwise (an outcome with no person has no `actor` key). */
const optionFields = (options: ChannelOutcomeOptions | undefined): ChannelOutcomeOptions => ({
  ...(options?.actor === undefined ? {} : { actor: options.actor }),
  ...(options?.candidateId === undefined ? {} : { candidateId: options.candidateId }),
});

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
  /**
   * The answer is given now (a rule-based channel, a test channel): no pause. From `poll` (#1520), `actor` says who
   * gave it, as the channel's system verified it: checked like `app.resume`'s actor before anything is recorded.
   */
  decided<TDecision>(
    decision: TDecision,
    options?: ChannelOutcomeOptions,
  ): DecidedOutcome<TDecision> {
    return { kind: ChannelOutcomeKind.Decided, decision, ...optionFields(options) };
  },
  /**
   * A person's free-text reply `poll` found (#1520): read by the pause's `@ChannelInterpreter` exactly as
   * `app.resume({ reply })` reads one, `actor` checked the same way. Not an outcome of `send`.
   */
  replied(reply: string, options?: ChannelOutcomeOptions): RepliedOutcome {
    return { kind: ChannelOutcomeKind.Replied, reply, ...optionFields(options) };
  },
} as const;

/** Whether a value `send` returned is a channel outcome (a project channel is checked at run time). */
export function isChannelOutcome(value: unknown): value is ChannelOutcome<unknown> {
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  if (value.kind === ChannelOutcomeKind.AwaitReply) return true;
  return value.kind === ChannelOutcomeKind.Decided && "decision" in value;
}

/** Whether a value `poll` returned is one of its outcomes (#1520): a `send` outcome, or a reply in a text. */
export function isChannelPollOutcome(value: unknown): value is ChannelPollOutcome<unknown> {
  if (isChannelOutcome(value)) return true;
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  return value.kind === ChannelOutcomeKind.Replied && "reply" in value;
}
