import { createHmac, timingSafeEqual } from "node:crypto";
import { ChannelOutcome } from "../../../../src/channels/channel-outcome.js";
import { PauseError } from "../../../../src/core/error-families/pause-errors.js";
import type { VirtualClock } from "../../../../src/testing/clock.js";
import {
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
 * a webhook that checks the signature, the window and the delivery id, looks the pause's tenant up by its id and resumes it
 * as the vendor's user, a channel whose notices are deduplicated by `deliveryId`. Each flaw a sabotage turns on is one rule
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
  readonly keepsReplaced?: boolean;
  /** NAT-free mode through the channel's `poll()` instead of calling `app.resume` itself. */
  readonly pollsThroughChannel?: boolean;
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
  const edits = new Map<string, number>();
  const deliveries = new Set<string>();
  const notices = new Set<string>();
  const replaced = new Set<string>();
  let sequence = 0;
  const edit = (pauseId: string, deliveryId: string): Promise<void> => {
    if (!flaws.skipsNoticeDedupe && notices.has(deliveryId)) return Promise.resolve();
    notices.add(deliveryId);
    edits.set(pauseId, (edits.get(pauseId) ?? 0) + 1);
    return Promise.resolve();
  };
  const answered = async (answer: TransportAnswer): Promise<number> => {
    const listed = await app.listPauses({
      allTenants: true,
      pauseId: answer.pauseId,
      includePauseIds: true,
    });
    const tenantId = flaws.skipsTenantLookup ? "default" : listed.items[0]?.tenantId;
    if (tenantId === undefined) return 404;
    try {
      await app.resume(
        { pauseId: answer.pauseId, decision: decisionOf(answer.approve) },
        { tenantId, actor: flaws.forgetsActor ? { id: "vendor" } : actorOf(answer.user) },
      );
      return 200;
    } catch (error) {
      if (error instanceof PauseError.PermissionDenied) return flaws.failsOnRefusal ? 500 : 403;
      if (error instanceof PauseError.Closed) return 200;
      throw error;
    }
  };
  const channel: TransportChannel = {
    send: (ask) => {
      if (ask.replaces !== undefined && !flaws.keepsReplaced) replaced.add(ask.replaces.pauseId);
      return Promise.resolve(ChannelOutcome.awaitReply({ externalRef: `message-${ask.pauseId}` }));
    },
    onPauseClosed: (event) => edit(event.pauseId, event.deliveryId),
    onPauseTimeoutChanged: (event) => edit(event.pauseId, event.deliveryId),
    onPauseExpiring: (event) => edit(event.pauseId, event.deliveryId),
    onPauseReassigned: (event) => edit(event.pauseId, event.deliveryId),
  };
  return {
    channel,
    actorOf,
    webhookRequest: (answer) => {
      const timestamp = String(clock.now().getTime());
      const body = JSON.stringify(answer);
      sequence += 1;
      return {
        headers: {
          "x-timestamp": timestamp,
          "x-signature": sign(timestamp, body),
          "x-delivery": `d-${String(sequence)}`,
        },
        body,
      };
    },
    handle: async (request: TransportWebhookRequest) => {
      const timestamp = request.headers["x-timestamp"] ?? "";
      if (!flaws.skipsSignature && !isSigned(request, timestamp)) return 401;
      if (!flaws.skipsWindow && !isFresh(clock, timestamp)) return 401;
      const delivery = request.headers["x-delivery"] ?? "";
      if (!flaws.skipsDeliveryDedupe && deliveries.has(delivery)) return 200;
      deliveries.add(delivery);
      return answered(JSON.parse(request.body) as TransportAnswer);
    },
    natFree: async (answer) => {
      if (flaws.pollsThroughChannel)
        return ChannelOutcome.decided(decisionOf(answer.approve), { actor: actorOf(answer.user) });
      await answered(answer);
      return undefined;
    },
    upstreamEdits: (pauseId) => edits.get(pauseId) ?? 0,
    isReplaced: (pauseId) => replaced.has(pauseId),
  };
}
