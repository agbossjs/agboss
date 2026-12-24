import type { PauseToolCallSummary, PauseTrailEntry } from "../channels/pause-contexts.js";
import type { Class } from "../components/injection.js";
import type { PauseInputOf } from "../flow/generated-types.js";

/**
 * The cards of the channel simulator (#1622): what a simulated channel was sent and what it was
 * told since, as the test reads it — snapshots, so a card a test holds never moves under it.
 */

/** What a channel was told of a pause. */
export type SimulatedNoticeKind =
  "closed" | "answerNotTaken" | "timeoutChanged" | "expiring" | "reassigned" | "joinFailed";

/** One notice a card's channel was told, once per `deliveryId`. */
export interface SimulatedNotice {
  readonly kind: SimulatedNoticeKind;
  readonly deliveryId: string;
  readonly at: Date;
  readonly event: unknown;
}

/** A card the simulated channel posted. */
export interface SimulatedCard<TTarget = unknown> {
  /** `card-1`, `card-2`, … in the order posted. */
  readonly cardId: string;
  /** What `send` gave the framework as `externalRef`: `sim:<channel>:<cardId>`. */
  readonly externalRef: string;
  readonly pauseId: string;
  readonly channel: string;
  readonly target: string;
  readonly input: PauseInputOf<TTarget>;
  readonly toolCall?: PauseToolCallSummary;
  readonly assignees?: readonly string[];
  /** The groups it is for (`{ group }`). */
  readonly assigneeGroups?: readonly string[];
  readonly askedAt: Date;
  readonly expiresAt?: Date;
  readonly trail: readonly PauseTrailEntry[];
  /** Not closed (answered, expired, cancelled, reassigned away) and not replaced. */
  readonly open: boolean;
  /** Its buttons still work: `false` once the card is closed or a newer card replaces it. */
  readonly buttonsEnabled: boolean;
  /** Why it is no longer open: the pause's closing reason, or `replaced`; absent while open. */
  readonly status?: string;
  /** The pause this card's send replaced (a reassignment to another channel or target). */
  readonly replacesPauseId?: string;
  readonly notices: readonly SimulatedNotice[];
}

/** What a test names a card by: its pause target's class (the latest open card), or a card the simulator gave. */
export type CardRef<TTarget extends Class> = TTarget | SimulatedCard<InstanceType<TTarget>>;

/** A card as the simulator keeps it: the same fields, moved by what the channel is told. */
export interface CardState {
  readonly cardId: string;
  readonly externalRef: string;
  readonly pauseId: string;
  readonly channel: string;
  readonly target: string;
  readonly input: unknown;
  readonly toolCall?: PauseToolCallSummary;
  assignees?: readonly string[] | undefined;
  assigneeGroups?: readonly string[] | undefined;
  readonly askedAt: Date;
  expiresAt?: Date | undefined;
  readonly trail: readonly PauseTrailEntry[];
  open: boolean;
  buttonsEnabled: boolean;
  status?: string;
  readonly replacesPauseId?: string;
  notices: readonly SimulatedNotice[];
}

/** The states as snapshots: a copy of each, its lists copied too. */
export function simulatedCardsOf(states: readonly CardState[]): readonly SimulatedCard[] {
  return states.map((state): SimulatedCard => ({
    cardId: state.cardId,
    externalRef: state.externalRef,
    pauseId: state.pauseId,
    channel: state.channel,
    target: state.target,
    input: state.input as PauseInputOf<unknown>,
    ...(state.toolCall === undefined ? {} : { toolCall: state.toolCall }),
    ...(state.assignees === undefined ? {} : { assignees: [...state.assignees] }),
    ...(state.assigneeGroups === undefined ? {} : { assigneeGroups: [...state.assigneeGroups] }),
    askedAt: state.askedAt,
    ...(state.expiresAt === undefined ? {} : { expiresAt: state.expiresAt }),
    trail: [...state.trail],
    open: state.open,
    buttonsEnabled: state.buttonsEnabled,
    ...(state.status === undefined ? {} : { status: state.status }),
    ...(state.replacesPauseId === undefined ? {} : { replacesPauseId: state.replacesPauseId }),
    notices: [...state.notices],
  }));
}
