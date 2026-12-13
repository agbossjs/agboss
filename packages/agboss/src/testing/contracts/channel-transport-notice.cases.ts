import { expect } from "vitest";
import { PauseClosedReason } from "../../infrastructure/pause-record.js";
import type { ChannelTransportCase, TransportCase } from "./channel-transport-case.js";
import { TRANSPORT_PAUSE, type TransportChannel } from "./channel-transport-data.js";

/**
 * The notice cases of `channelTransportContract` (#1520, #1565): each lifecycle notice edits the vendor's message once
 * per `deliveryId`, on any pod by the event's `externalRef`, and not at all — nothing guessed — when the pause has none.
 */

/** The notice as the core tells it: with the pause's `externalRef` when `send` returned one. */
const notice = (deliveryId: string, externalRef: string | undefined) => ({
  pauseId: TRANSPORT_PAUSE,
  deliveryId,
  input: { amount: 10 },
  ...(externalRef === undefined ? {} : { externalRef }),
});

/** How a hook is told of its notice: the channel it is told on, the delivery, the card's ref. */
type Deliver = (
  channel: TransportChannel,
  deliveryId: string,
  externalRef: string | undefined,
) => Promise<void> | undefined;

/** A notice delivered twice with one `deliveryId`: one edit of the vendor's message. */
const twiceOnce = (hook: keyof TransportChannel, deliver: Deliver): ChannelTransportCase => ({
  name: `${hook} delivered twice with one deliveryId edits the vendor's message once`,
  hook,
  run: async ({ harness }: TransportCase): Promise<void> => {
    await deliver(harness.channel, "delivery-1", harness.externalRef);
    await deliver(harness.channel, "delivery-1", harness.externalRef);
    expect(harness.upstreamEdits(TRANSPORT_PAUSE)).toBe(1);
  },
});

/** A notice delivered to a pod that sent nothing: the card is found by `event.externalRef` alone, and edited once. */
const onAnotherPod = (hook: keyof TransportChannel, deliver: Deliver): ChannelTransportCase => ({
  name: `${hook} delivered to another pod (no in-memory state) edits the card its externalRef names`,
  hook,
  run: async ({ harness }: TransportCase): Promise<void> => {
    const pod = await harness.anotherPod();
    await deliver(pod, "delivery-1", harness.externalRef);
    expect(harness.upstreamEdits(TRANSPORT_PAUSE)).toBe(1);
  },
});

/** A notice of a pause with no `externalRef`: a no-op on any pod — nothing edited, nothing guessed, nothing thrown. */
const withoutRef = (hook: keyof TransportChannel, deliver: Deliver): ChannelTransportCase => ({
  name: `${hook} with no externalRef is a no-op: no card is guessed`,
  hook,
  run: async ({ harness }: TransportCase): Promise<void> => {
    await deliver(harness.channel, "delivery-1", undefined);
    await deliver(await harness.anotherPod(), "delivery-2", undefined);
    expect(harness.upstreamEdits(TRANSPORT_PAUSE)).toBe(0);
  },
});

/** The notices a transport may be told, each as the core tells it. */
const NOTICE_DELIVERIES: readonly (readonly [keyof TransportChannel, Deliver])[] = [
  [
    "onPauseClosed",
    (channel, deliveryId, externalRef) =>
      channel.onPauseClosed?.({
        ...notice(deliveryId, externalRef),
        reason: PauseClosedReason.Answered,
        closedAt: new Date("2026-01-05T09:30:00.000Z"),
      }),
  ],
  [
    "onPauseTimeoutChanged",
    (channel, deliveryId, externalRef) =>
      channel.onPauseTimeoutChanged?.({
        ...notice(deliveryId, externalRef),
        expiresAt: new Date("2026-01-06T09:00:00.000Z"),
      }),
  ],
  [
    "onPauseExpiring",
    (channel, deliveryId, externalRef) =>
      channel.onPauseExpiring?.({
        ...notice(deliveryId, externalRef),
        expiresAt: new Date("2026-01-06T09:00:00.000Z"),
      }),
  ],
  [
    "onPauseReassigned",
    (channel, deliveryId, externalRef) =>
      channel.onPauseReassigned?.({
        ...notice(deliveryId, externalRef),
        previousTarget: "refund-tool-approval",
        previousChannel: "refund-approval-channel",
        channel: "refund-approval-channel",
      }),
  ],
];

/** The notice cases: three for each hook a channel may have. */
export const NOTICE_CASES: readonly ChannelTransportCase[] = NOTICE_DELIVERIES.flatMap(
  ([hook, deliver]) => [
    twiceOnce(hook, deliver),
    onAnotherPod(hook, deliver),
    withoutRef(hook, deliver),
  ],
);
