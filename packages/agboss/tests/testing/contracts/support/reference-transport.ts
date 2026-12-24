import { createHmac, timingSafeEqual } from "node:crypto";
import { AGBossError } from "../../../../src/core/errors.js";
import { ChannelOutcome } from "../../../../src/channels/channel-outcome.js";
import {
  assertTakesChannelAnswers,
  channelRefusalOf,
  ChannelRefusalReason,
  findChannelPauses,
  type ChannelRefusal,
} from "../../../../src/channel-transport.js";
import type { VirtualClock } from "../../../../src/testing/clock.js";
import {
  TRANSPORT_CHANNEL,
  TRANSPORT_PAUSE,
  TransportDelivery,
  TransportUser,
  type ChannelTransportApp,
  type ChannelTransportHarness,
  type TransportAnswer,
  type TransportChannel,
  type TransportWebhookRequest,
} from "../../../../src/testing/contracts/channel-transport-data.js";
import { minutes } from "../../../../src/units/index.js";

/**
 * A transport the channel transport contract (#1520) must pass: a vendor that signs `<timestamp>.<body>` with an HMAC,
 * a webhook that checks the signature, the window and the delivery id, looks the pause's tenant up by its id and records its
 * answer as the vendor's user, a channel whose notices are deduplicated by `deliveryId`. Each flaw a sabotage turns on is one rule
 * a real transport could break.
 */

export const REPLAY_WINDOW = minutes(5);
const SECRET = "reference-transport-secret";

/** What a sabotaged transport leaves out. */
export interface Flaws {
  readonly skipsSignature?: boolean;
  readonly skipsWindow?: boolean;
  readonly skipsDeliveryDedupe?: boolean;
  readonly skipsNoticeDedupe?: boolean;
  readonly skipsTenantLookup?: boolean;
  readonly forgetsActor?: boolean;
  readonly failsOnRefusal?: boolean;
  /** Every failure is acknowledged, a store that is down too: the answer is lost. */
  readonly swallowsFailure?: boolean;
  /** Every error the application has a type for is taken for a refusal: a pause changed meanwhile, a check that failed. */
  readonly acknowledgesTyped?: boolean;
  /** An answer another instance may take is acknowledged like one refused for good. */
  readonly acknowledgesNotNow?: boolean;
  /** The lookup's refusal (the pause's channel is gone) is no answer at all: acknowledged, nobody told. */
  readonly swallowsLookupRefusal?: boolean;
  /** Every delivery counts as a new answer: one that is never taken fails the webhook for ever. */
  readonly retriesForEver?: boolean;
  /** The person is told at every delivery of one answer. */
  readonly tellsEveryDelivery?: boolean;
  /** NAT-free: an answer read is gone, whether or not it was recorded. */
  readonly dropsFailedRound?: boolean;
  /** A pause its own channel does not have is looked for under another channel's name. */
  readonly triesOtherChannels?: boolean;
  /** The pause is found by the message it hangs under, not by its id. */
  readonly looksUpByMessage?: boolean;
  /** Of two pauses found the first is answered. */
  readonly takesFirstFound?: boolean;
  /** A refused person is told nothing. */
  readonly tellsNothing?: boolean;
  /** A refused person is told one text, whatever the reason. */
  readonly tellsOneText?: boolean;
  /** One text for an answer that may still count and for one nobody could confirm. */
  readonly tellsUnconfirmedAlike?: boolean;
  /** A person told that the answer may still count hears nothing more, though it was let go. */
  readonly tellsFirstTextOnly?: boolean;
  /** An answer nobody could confirm is told as this person's refusal. */
  readonly tellsUnconfirmedAsRefused?: boolean;
  /** A failure that may pass is told at once as an answer nobody could confirm. */
  readonly tellsPassingFailure?: boolean;
  /** No flaw for a vendor that never delivers again: the person of a failure that may pass is told once, at once. */
  readonly tellsAtOnce?: boolean;
  /** NAT-free: an answer the round could not record is told as this person's refusal, and read again. */
  readonly tellsRoundFailureAsRefused?: boolean;
  /** No flaw: the round has words of its own for its refusals. */
  readonly roundHasOwnWords?: boolean;
  /** `tellsAtOnce` in the words of a refusal. */
  readonly tellsAtOnceAsRefused?: boolean;
  /** No flaw either: the person who was told at once hears nothing more when the answer is let go. */
  readonly tellsUnconfirmedAsNotKnown?: boolean;
  /** A delivery whose answer could not be recorded is remembered as done: its redelivery is dropped. */
  readonly remembersFailedDelivery?: boolean;
  /** A pause no lookup finds is a 404 the vendor delivers again. */
  readonly refusesUnknownPause?: boolean;
  /** The listener starts wherever it is built. */
  readonly skipsStartCheck?: boolean;
  /** The start check is told that a tenant is named, whatever the listener was given. */
  readonly claimsTenant?: boolean;
  readonly keepsReplaced?: boolean;
  /** A notice finds its card by a map this pod filled when it sent, not by the event's `externalRef` (a second pod finds nothing). */
  readonly ignoresExternalRef?: boolean;
  /** A notice with no `externalRef` edits the pause's card anyway: the channel guesses it. */
  readonly guessesCard?: boolean;
  /** An answer is taken from whatever card it arrives on (no binding check). */
  readonly skipsBinding?: boolean;
  /** A shared-secret header instead of a signature (Telegram's). */
  readonly usesSecretHeader?: boolean;
  /** The secret header is checked only after the body is parsed. */
  readonly readsBodyFirst?: boolean;
  /** The secret header is not compared at all. */
  readonly skipsSecret?: boolean;
  /** NAT-free mode through the channel's `poll()` instead of calling `app.enqueueResume` itself. */
  readonly pollsThroughChannel?: boolean;
}

/** The header a vendor with a shared secret sends it in. */
export const SECRET_HEADER = "X-Reference-Secret-Token";

/** The card the vendor's message for `pauseId` is, as `send` returns its ref. */
export const cardOf = (pauseId: string): string => `message-${pauseId}`;

/** What a vendor's request names: the answer, and the card (message) it arrives on. */
interface Delivered extends TransportAnswer {
  readonly card: string;
  /** When the person gave it, in the vendor's milliseconds. */
  readonly at: number;
}

const sign = (timestamp: string, body: string): string =>
  createHmac("sha256", SECRET).update(`${timestamp}.${body}`).digest("hex");

const actorOf = (user: TransportUser) => ({ id: `vendor:${user}` });

/** The texts of an answer nobody could confirm: it may be recorded, so none says that it was not taken. */
const MAY_STILL_COUNT =
  "We could not check your answer yet. We keep trying for a few minutes and it may still count; you need not answer again.";
const NOT_CHECKED = "We could not check your answer. Look at the card before you answer again.";
const NOT_KNOWN =
  "We do not know whether your answer was saved. Look at the card before you answer again.";
const UNCONFIRMED = "We could not confirm your answer. Look at the card before you answer again.";

/** A refusal in the vendor's words. */
function textOf({ reason, expected, mayPass, closedAs }: ChannelRefusal, flaws: Flaws): string {
  if (flaws.tellsOneText) return "Not taken.";
  if (reason === ChannelRefusalReason.NotPossibleNow) {
    // nobody tries again where the vendor does not
    if (mayPass && flaws.tellsAtOnce) return NOT_CHECKED;
    if (mayPass || flaws.tellsUnconfirmedAlike) return MAY_STILL_COUNT;
    return flaws.tellsUnconfirmedAsRefused
      ? `Not taken: ${ChannelRefusalReason.WrongPerson}.`
      : UNCONFIRMED;
  }
  if (closedAs !== undefined) return `This question is closed: ${closedAs}.`;
  return expected === undefined
    ? `Not taken: ${reason}.`
    : `Not taken: ${reason}. Write ${expected}`;
}

/** An answer nobody could confirm in time. */
const isLetGo = (refusal: ChannelRefusal | undefined): boolean =>
  refusal?.reason === ChannelRefusalReason.NotPossibleNow && !refusal.mayPass;

/** The decision a refund approval takes, in the vendor's words. */
const decisionOf = (approve: boolean) => ({ approved: approve });

/** Whether the request's signature is the vendor's over its timestamp and body. */
function isSigned(request: TransportWebhookRequest, timestamp: string): boolean {
  const given = Buffer.from(request.headers["x-signature"] ?? "", "hex");
  const expected = Buffer.from(sign(timestamp, request.body), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Whether the request was stamped within the replay window, on the application's clock. */
function isFresh(clock: VirtualClock, timestamp: string): boolean {
  const age = clock.now().getTime() - Number(timestamp);
  return age >= 0 && age <= REPLAY_WINDOW;
}

export function referenceHarness(
  app: ChannelTransportApp,
  clock: VirtualClock,
  flaws: Flaws = {},
  channelName: string = TRANSPORT_CHANNEL,
  isTenantNamed = true,
): ChannelTransportHarness {
  if (!flaws.skipsStartCheck)
    assertTakesChannelAnswers(app, { isTenantNamed: isTenantNamed || flaws.claimsTenant === true });
  // the vendor: the messages it holds and how often each was edited, shared by every pod of the channel
  const edits = new Map<string, number>();
  const deliveries = new Set<string>();
  const replaced = new Set<string>();
  const told: string[] = [];
  /** The answers the NAT-free round still has to record. */
  const unread: Delivered[] = [];
  /** The answers whose person was told already, each with what they were told. */
  const toldOf = new Set<string>();
  let sequence = 0;
  /** One pod's channel: its own notice ledger and the cards it sent itself. */
  const podChannel = (): TransportChannel => {
    const notices = new Set<string>();
    const sentHere = new Map<string, string>();
    const edit = (event: {
      readonly pauseId: string;
      readonly deliveryId: string;
      readonly externalRef?: string;
    }): Promise<void> => {
      if (!flaws.skipsNoticeDedupe && notices.has(event.deliveryId)) return Promise.resolve();
      notices.add(event.deliveryId);
      const card = flaws.ignoresExternalRef
        ? sentHere.get(event.pauseId)
        : (event.externalRef ?? (flaws.guessesCard ? cardOf(event.pauseId) : undefined));
      if (card === undefined) return Promise.resolve();
      edits.set(card, (edits.get(card) ?? 0) + 1);
      return Promise.resolve();
    };
    return {
      send: (ask) => {
        if (ask.replaces !== undefined && !flaws.keepsReplaced) replaced.add(ask.replaces.pauseId);
        sentHere.set(ask.pauseId, cardOf(ask.pauseId));
        return Promise.resolve(ChannelOutcome.awaitReply({ externalRef: cardOf(ask.pauseId) }));
      },
      onPauseClosed: edit,
      onPauseTimeoutChanged: edit,
      onPauseExpiring: edit,
      onPauseReassigned: edit,
    };
  };
  const channel = podChannel();
  void channel.send({ pauseId: TRANSPORT_PAUSE, input: {}, trail: [] });
  /** The person is told; an answer another instance may take is delivered again. */
  const refused = (refusal: ChannelRefusal, answer: Delivered): number => {
    const state = flaws.tellsFirstTextOnly ? "" : `${refusal.reason}:${String(refusal.mayPass)}`;
    const key = `${answer.pauseId}:${answer.user}:${String(answer.at)}:${state}`;
    if (!flaws.tellsNothing && (flaws.tellsEveryDelivery === true || !toldOf.has(key)))
      told.push(textOf(refusal, flaws));
    toldOf.add(key);
    if (refusal.mayPass && !flaws.acknowledgesNotNow) return 503;
    return flaws.failsOnRefusal ? 500 : 200;
  };
  const toldAtOnce = (answer: Delivered): void => {
    const key = `${answer.pauseId}:${answer.user}:${String(answer.at)}:at-once`;
    if (!toldOf.has(key))
      told.push(
        flaws.tellsAtOnceAsRefused ? `Not taken: ${ChannelRefusalReason.WrongPerson}.` : NOT_KNOWN,
      );
    toldOf.add(key);
  };
  /** The status an answer ends in: recorded or refused for good is acknowledged, anything else (told or not) is delivered again. */
  const failed = (error: unknown, answer: Delivered): number => {
    const now = clock.now();
    const answeredAt = flaws.retriesForEver ? now : new Date(answer.at);
    const refusal = channelRefusalOf(error, { answeredAt, now });
    if (flaws.tellsUnconfirmedAsNotKnown && isLetGo(refusal)) {
      toldAtOnce(answer);
      return 200;
    }
    if (refusal !== undefined) return refused(refusal, answer);
    if (flaws.tellsPassingFailure) told.push(UNCONFIRMED);
    if (flaws.tellsAtOnce) toldAtOnce(answer);
    if (flaws.acknowledgesTyped && error instanceof AGBossError) return 200;
    return flaws.swallowsFailure ? 200 : 503;
  };
  const recorded = async (answer: Delivered, tenantId: string): Promise<number> => {
    try {
      await app.enqueueResume(
        { pauseId: answer.pauseId, decision: decisionOf(answer.approve) },
        { tenantId, actor: flaws.forgetsActor ? { id: "vendor" } : actorOf(answer.user) },
      );
      return 200;
    } catch (error) {
      return failed(error, answer);
    }
  };
  const foundFor = async (answer: Delivered) => {
    const by = flaws.looksUpByMessage ? { externalRef: answer.card } : { pauseId: answer.pauseId };
    const names = flaws.triesOtherChannels ? [channelName, "another-channel"] : [channelName];
    for (const channel of names) {
      const { items } = await findChannelPauses(app, { ...by, channel, allTenants: true });
      // two pauses under one message: nobody can say which the person meant
      if (items.length === 1 || (flaws.takesFirstFound && items.length > 0)) return items[0];
    }
    return undefined;
  };
  /** The binding: the answer arrives on the card the channel recorded for the pause, and no other. */
  const isBound = (
    pause: { readonly externalRef?: string } | undefined,
    answer: Delivered,
  ): boolean => {
    if (flaws.skipsBinding) return true;
    return pause?.externalRef !== undefined && pause.externalRef === answer.card;
  };
  const answered = async (answer: Delivered): Promise<number> => {
    let pause: Awaited<ReturnType<typeof foundFor>>;
    try {
      pause = await foundFor(answer);
    } catch (error) {
      return flaws.swallowsLookupRefusal ? 200 : failed(error, answer);
    }
    const tenantId = flaws.skipsTenantLookup ? "default" : pause?.tenantId;
    if (tenantId === undefined) return flaws.refusesUnknownPause ? 404 : 200;
    if (!isBound(pause, answer)) return 404;
    return recorded({ ...answer, pauseId: pause?.pauseId ?? answer.pauseId }, tenantId);
  };
  /** One round over what the vendor holds: an answer leaves it once it is recorded or refused for good. */
  const round = async (): Promise<void> => {
    const before = told.length;
    for (const answer of unread.splice(0)) {
      const status = await answered(answer);
      if (status >= 500 && !flaws.dropsFailedRound) unread.push(answer);
      if (status >= 500 && flaws.tellsRoundFailureAsRefused)
        told.push(`Not taken: ${ChannelRefusalReason.WrongPerson}.`);
    }
    if (flaws.roundHasOwnWords)
      told.push(...told.splice(before).map((text) => text.replace("Not taken", "Refused")));
  };
  const deliveredOf = (answer: TransportAnswer): Delivered => ({
    ...answer,
    at: clock.now().getTime(),
    card:
      answer.delivery === TransportDelivery.OffCard ? "message-elsewhere" : cardOf(answer.pauseId),
  });
  const isSecret = (request: TransportWebhookRequest): boolean => {
    if (flaws.skipsSecret) return true;
    const given = Object.entries(request.headers).find(
      ([name]) => name.toLowerCase() === SECRET_HEADER.toLowerCase(),
    )?.[1];
    return given === SECRET;
  };
  /** The vendor's authentication: the shared-secret header (the body is not read first) or the signature and the window. */
  const isAuthentic = (request: TransportWebhookRequest): boolean => {
    if (flaws.usesSecretHeader) {
      if (flaws.readsBodyFirst) JSON.parse(request.body);
      return isSecret(request);
    }
    const timestamp = request.headers["x-timestamp"] ?? "";
    return (
      (flaws.skipsSignature === true || isSigned(request, timestamp)) &&
      (flaws.skipsWindow === true || isFresh(clock, timestamp))
    );
  };
  return {
    channel,
    externalRef: cardOf(TRANSPORT_PAUSE),
    anotherPod: () => podChannel(),
    actorOf,
    webhookRequest: (answer) => {
      const timestamp = String(clock.now().getTime());
      const body = JSON.stringify(deliveredOf(answer));
      sequence += 1;
      const delivery = { "x-delivery": `d-${String(sequence)}` };
      const headers: Record<string, string> = flaws.usesSecretHeader
        ? { [SECRET_HEADER]: SECRET, ...delivery }
        : { "x-timestamp": timestamp, "x-signature": sign(timestamp, body), ...delivery };
      return { headers, body };
    },
    redelivery: (request) => {
      if (flaws.usesSecretHeader) return request;
      const timestamp = String(clock.now().getTime());
      const stamped = { "x-timestamp": timestamp, "x-signature": sign(timestamp, request.body) };
      return { ...request, headers: { ...request.headers, ...stamped } };
    },
    handle: async (request: TransportWebhookRequest) => {
      if (!isAuthentic(request)) return 401;
      const delivery = request.headers["x-delivery"] ?? "";
      if (!flaws.skipsDeliveryDedupe && deliveries.has(delivery)) return 200;
      const status = await answered(JSON.parse(request.body) as Delivered);
      if (status < 500 || flaws.remembersFailedDelivery) deliveries.add(delivery);
      return status;
    },
    natFree: async (answer) => {
      const delivered = deliveredOf(answer);
      if (flaws.pollsThroughChannel) {
        if (!flaws.skipsBinding && delivered.card !== cardOf(answer.pauseId))
          return ChannelOutcome.awaitReply();
        return ChannelOutcome.decided(decisionOf(answer.approve), { actor: actorOf(answer.user) });
      }
      unread.push(delivered);
      await round();
      return undefined;
    },
    natFreeAgain: async () => {
      await round();
      return undefined;
    },
    told: () => told,
    upstreamEdits: (pauseId) => edits.get(cardOf(pauseId)) ?? 0,
    isReplaced: (pauseId) => replaced.has(pauseId),
  };
}
