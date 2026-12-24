import type { PauseClosedReason } from "../infrastructure/pause-record.js";
import type { ChannelVerifies } from "./channel-handler.js";
import type {
  PauseActor,
  PauseAssignment,
  PauseToolCallSummary,
  PauseTrailEntry,
} from "./pause-contexts.js";
import type { PauseDeliveredEvent } from "../pause/notice-events.js";

/**
 * A channel as the framework calls it (#267): its typed `send` erased — the ask's value is the
 * role's question, the returned outcome is checked at run time (`isChannelOutcome`) — and its
 * optional notices (#940).
 */
export interface ChannelSender {
  readonly verifies?: ChannelVerifies | undefined;
  send(ask: ChannelSenderSend): Promise<unknown>;
  poll?(ask: ChannelSenderPoll): Promise<unknown>;
  onPauseClosed?(event: ChannelSenderClosed): Promise<void>;
  onPauseAnswerNotTaken?(event: ChannelSenderNotTaken): Promise<void>;
  onPauseTimeoutChanged?(event: ChannelSenderTimeoutChanged): Promise<void>;
  onPauseExpiring?(event: ChannelSenderExpiring): Promise<void>;
  onPauseReassigned?(event: ChannelSenderReassigned): Promise<void>;
  onPauseJoinFailed?(event: ChannelSenderJoinFailed): Promise<void>;
}

/** The ask as the framework builds it: the pause's id and what it asks. */
export interface ChannelSenderAsk {
  readonly pauseId: string;
  /** What it asks (the tool call's arguments, or the external task's input), `sensitive` fields masked. */
  readonly input: unknown;
  /** The tool call an approval waits on. */
  readonly toolCall?: PauseToolCallSummary;
}

/** The ask a channel is sent: the pause's id and question, its deadline, who it is for, its chain of custody — and, on a reassigned send, what it replaces (#946). */
export interface ChannelSenderSend extends ChannelSenderAsk, PauseAssignment {
  readonly expiresAt?: Date;
  readonly trail: readonly PauseTrailEntry[];
  readonly replaces?: { readonly pauseId: string };
}

/** The ask of a poll as the framework builds it (#1492): the pause's id and question, and how the polling stands. */
export interface ChannelSenderPoll extends ChannelSenderAsk {
  readonly externalRef?: string;
  readonly askedAt: Date;
  readonly expiresAt?: Date;
  readonly attempt: number;
  readonly lastPolledAt?: Date;
  readonly refusedCandidateIds: readonly string[];
  readonly lastRefusedCandidateId?: string;
  readonly signal: AbortSignal;
}

/**
 * What every notice to a channel carries beside the ask (#1565): the pause's `externalRef` — the delivery ref the
 * channel's `send` returned — so a pod that did not send the card can find it. Absent when `send` returned none.
 */
export interface ChannelSenderNotice extends ChannelSenderAsk, PauseDeliveredEvent {
  readonly externalRef?: string;
}

/** A close as the framework builds it, typed per role by the channel's own signature. */
export interface ChannelSenderClosed extends ChannelSenderNotice {
  readonly reason: PauseClosedReason;
  readonly closedAt: Date;
  readonly actor?: PauseActor;
  readonly answer?: unknown;
}

/** An answer never applied, as the framework builds it. */
export interface ChannelSenderNotTaken extends ChannelSenderNotice {
  readonly reason: PauseClosedReason.Cancelled | PauseClosedReason.TreeEnded;
  readonly at: Date;
  readonly actor?: PauseActor;
  readonly answer: unknown;
}

/** A timeout change as the framework builds it (#942, #1307): each deadline absent when there is none. */
export interface ChannelSenderTimeoutChanged extends ChannelSenderNotice {
  readonly expiresAt?: Date;
  readonly previousExpiresAt?: Date;
  /** Who changed it; absent for the framework's own. */
  readonly actor?: PauseActor;
  /** Why, as the chain of custody keeps it (PII-masked). */
  readonly reason?: string;
}

/** A reminder as the framework builds it (#942). */
export interface ChannelSenderExpiring extends ChannelSenderNotice {
  readonly expiresAt: Date;
}

/** An in-place reassignment as the framework builds it (#1307d). */
export interface ChannelSenderReassigned extends ChannelSenderNotice, PauseAssignment {
  readonly previousTarget: string;
  readonly previousChannel: string;
  readonly channel: string;
  readonly previousAssignees?: readonly string[];
  readonly previousAssigneeGroups?: readonly string[];
  readonly expiresAt?: Date;
  readonly previousExpiresAt?: Date;
  readonly reason?: string;
}

/** A failed join as the framework builds it (#945). */
export interface ChannelSenderJoinFailed extends ChannelSenderNotice {
  readonly launch: string;
  readonly errorCode: string;
  readonly at: Date;
}
