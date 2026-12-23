import { createHmac, timingSafeEqual } from "node:crypto";
import { ChannelOutcome } from "../../../../src/channels/channel-outcome.js";
import {
  assertTakesChannelAnswers,
  channelRefusalOf,
  findChannelPauses,
} from "../../../../src/channel-transport.js";
import type { VirtualClock } from "../../../../src/testing/clock.js";
import {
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
  /** A delivery whose answer could not be recorded is remembered as done: its redelivery is dropped. */
  readonly remembersFailedDelivery?: boolean;
  /** A pause no lookup finds is a 404 the vendor delivers again. */
  readonly refusesUnknownPause?: boolean;
  /** The listener starts wherever it is built. */
  readonly skipsStartCheck?: boolean;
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
}

const sign = (timestamp: string, body: string): string =>
  createHmac("sha256", SECRET).update(`${timestamp}.${body}`).digest("hex");

const actorOf = (user: TransportUser) => ({ id: `vendor:${user}` });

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
): ChannelTransportHarness {
  if (!flaws.skipsStartCheck) assertTakesChannelAnswers(app);
  // the vendor: the messages it holds and how often each was edited, shared by every pod of the channel
  const edits = new Map<string, number>();
  const deliveries = new Set<string>();
  const replaced = new Set<string>();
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
  /** The status an answer ends in: recorded or refused for good is acknowledged, anything else is delivered again. */
  const recorded = async (answer: Delivered, tenantId: string): Promise<number> => {
    try {
      await app.enqueueResume(
        { pauseId: answer.pauseId, decision: decisionOf(answer.approve) },
        { tenantId, actor: flaws.forgetsActor ? { id: "vendor" } : actorOf(answer.user) },
      );
      return 200;
    } catch (error) {
      // a real transport tells the person why, in its vendor's words
      if (channelRefusalOf(error) !== undefined) return flaws.failsOnRefusal ? 500 : 200;
      return flaws.swallowsFailure ? 200 : 503;
    }
  };
  const answered = async (answer: Delivered): Promise<number> => {
    const found = await findChannelPauses(app, { pauseId: answer.pauseId });
    const pause = found.items[0];
    const tenantId = flaws.skipsTenantLookup ? "default" : pause?.tenantId;
    if (tenantId === undefined) return flaws.refusesUnknownPause ? 404 : 200;
    // the binding: the answer arrives on the card the channel recorded for the pause, and no other
    const isBound = pause?.externalRef !== undefined && pause.externalRef === answer.card;
    return flaws.skipsBinding || isBound ? recorded(answer, tenantId) : 404;
  };
  const deliveredOf = (answer: TransportAnswer): Delivered => ({
    ...answer,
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
      await answered(delivered);
      return undefined;
    },
    upstreamEdits: (pauseId) => edits.get(cardOf(pauseId)) ?? 0,
    isReplaced: (pauseId) => replaced.has(pauseId),
  };
}
