import { assignmentOf } from "../channels/pause-assignment.js";
import { ChannelOutcome, type ChannelPollOutcome } from "../channels/channel-outcome.js";
import type { ChannelAsk } from "../channels/channel-handler.js";
import type { Class } from "../components/injection.js";
import { nameOf } from "../components/name-of.js";
import type { VirtualClock } from "./clock.js";
import type { CardState, SimulatedNoticeKind } from "./channel-simulator-cards.js";

/**
 * What a simulator's channels were sent and told (#1622): the cards in the order posted, the poll
 * outcomes a test queued, and the rules by which a notice moves a card.
 */

/** What a simulated channel tells the book of a notice. */
export interface NoticeOf {
  readonly kind: SimulatedNoticeKind;
  readonly pauseId: string;
  readonly deliveryId: string;
  readonly event: unknown;
  readonly status?: string;
  readonly expiresAt?: Date | undefined;
  readonly assignees?: readonly string[] | undefined;
  readonly assigneeGroups?: readonly string[] | undefined;
}

export class CardBook {
  readonly cards: CardState[] = [];
  readonly #byPause = new Map<string, CardState>();
  readonly #polls = new Map<string, ChannelPollOutcome<unknown>[]>();

  constructor(private readonly clock: VirtualClock) {}

  /** Posts the card of a `send` — the same one for a send repeated with its `pauseId` — and the outcome the channel returns. */
  receive(
    channel: string,
    target: Class,
    ask: ChannelAsk<unknown>,
  ): ReturnType<typeof ChannelOutcome.awaitReply> {
    const known = this.#byPause.get(ask.pauseId);
    if (known !== undefined) return ChannelOutcome.awaitReply({ externalRef: known.externalRef });
    const cardId = `card-${String(this.cards.length + 1)}`;
    const externalRef = `sim:${channel}:${cardId}`;
    const card: CardState = {
      cardId,
      externalRef,
      pauseId: ask.pauseId,
      channel,
      target: nameOf(target),
      input: ask.input,
      ...(ask.toolCall === undefined ? {} : { toolCall: ask.toolCall }),
      ...assignmentOf(ask),
      askedAt: this.clock.now(),
      ...(ask.expiresAt === undefined ? {} : { expiresAt: ask.expiresAt }),
      trail: ask.trail,
      open: true,
      buttonsEnabled: true,
      ...(ask.replaces === undefined ? {} : { replacesPauseId: ask.replaces.pauseId }),
      notices: [],
    };
    this.#byPause.set(ask.pauseId, card);
    this.cards.push(card);
    this.#replace(ask.replaces?.pauseId);
    return ChannelOutcome.awaitReply({ externalRef });
  }

  /** A send that replaces an older pause's message takes that card's buttons off. */
  #replace(pauseId: string | undefined): void {
    const old = pauseId === undefined ? undefined : this.#byPause.get(pauseId);
    if (old === undefined) return;
    old.buttonsEnabled = false;
    old.open = false;
    old.status = "replaced";
  }

  queuePoll(target: string, outcome: ChannelPollOutcome<unknown>): void {
    this.#polls.set(target, [...(this.#polls.get(target) ?? []), outcome]);
  }

  /** The next queued outcome of the target's channel; else it waits on. */
  nextPoll(target: string): ChannelPollOutcome<unknown> {
    return this.#polls.get(target)?.shift() ?? ChannelOutcome.awaitReply();
  }

  /** A notice the channel was told: kept once per `deliveryId`, and the card moved by it. */
  noticed(notice: NoticeOf): void {
    const card = this.#byPause.get(notice.pauseId);
    if (card === undefined || card.notices.some((one) => one.deliveryId === notice.deliveryId))
      return;
    const { kind, deliveryId, event } = notice;
    card.notices = [...card.notices, { kind, deliveryId, at: this.clock.now(), event }];
    if (kind === "closed") {
      card.open = false;
      card.buttonsEnabled = false;
      card.status = notice.status ?? "closed";
    }
    if (kind === "timeoutChanged") card.expiresAt = notice.expiresAt;
    if (kind === "reassigned") {
      card.assignees = notice.assignees;
      card.assigneeGroups = notice.assigneeGroups;
      if (notice.expiresAt !== undefined) card.expiresAt = notice.expiresAt;
    }
  }

  count(card: CardState, kind: SimulatedNoticeKind): number {
    return card.notices.filter((notice) => notice.kind === kind).length;
  }
}
