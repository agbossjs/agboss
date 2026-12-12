import { expect } from "vitest";
import { ChannelOutcomeKind } from "../../channels/channel-outcome.js";
import { PauseClosedReason } from "../../infrastructure/pause-record.js";
import { seconds, type Milliseconds } from "../../units/index.js";
import type { FakeTransportApp } from "./channel-transport-app.js";
import {
  TRANSPORT_PAUSE,
  TRANSPORT_TENANT,
  TransportUser,
  type ChannelTransportHarness,
  type ChannelTransportTarget,
  type TransportAnswer,
  type TransportChannel,
} from "./channel-transport-data.js";
import type { VirtualClock } from "../clock.js";

/**
 * The cases of `channelTransportContract` (#1520): what every official channel transport keeps, whatever its vendor — a
 * webhook that refuses a forged or replayed request and answers a pause once, as the person its vendor verified; the same
 * answer read with no inbound port; a person the target refuses refused; each lifecycle notice applied once per delivery;
 * a replacing send that takes the old message's buttons off.
 */

/** What one case works with. */
export interface TransportCase {
  readonly harness: ChannelTransportHarness;
  readonly app: FakeTransportApp;
  readonly clock: VirtualClock;
  readonly target: ChannelTransportTarget;
}

/** One case, and — for a notice — the hook it needs (a channel without it skips the case, saying so). */
export interface ChannelTransportCase {
  readonly name: string;
  readonly hook?: keyof TransportChannel;
  readonly run: (one: TransportCase) => Promise<void>;
}

const answerBy = (user: TransportUser, approve = true): TransportAnswer => ({
  pauseId: TRANSPORT_PAUSE,
  approve,
  user,
});

/** What a resume the application recorded must carry: the pause, its tenant, the verified actor. */
function expectAnsweredBy(one: TransportCase, user: TransportUser): void {
  const [recorded, ...more] = one.app.seen;
  expect(more, "the transport resumed the pause more than once").toStrictEqual([]);
  expect(recorded?.isRecorded, "the resume was refused").toBe(true);
  expect(recorded?.request.pauseId).toBe(TRANSPORT_PAUSE);
  expect(recorded?.options).toMatchObject({
    tenantId: TRANSPORT_TENANT,
    actor: one.harness.actorOf(user),
  });
}

const isClientError = (status: number): boolean => status >= 400 && status < 500;

const notice = (deliveryId: string) => ({
  pauseId: TRANSPORT_PAUSE,
  deliveryId,
  input: { amount: 10 },
});

/** A notice delivered twice with one `deliveryId`: one edit of the vendor's message. */
const twiceOnce = (
  hook: keyof TransportChannel,
  deliver: (channel: TransportChannel, deliveryId: string) => Promise<void> | undefined,
): ChannelTransportCase => ({
  name: `${hook} delivered twice with one deliveryId edits the vendor's message once`,
  hook,
  run: async ({ harness }: TransportCase): Promise<void> => {
    await deliver(harness.channel, "delivery-1");
    await deliver(harness.channel, "delivery-1");
    expect(harness.upstreamEdits(TRANSPORT_PAUSE)).toBe(1);
  },
});

export const CHANNEL_TRANSPORT_CASES: readonly ChannelTransportCase[] = [
  {
    name: "a tampered request is refused with 401 and nothing is resumed",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      const status = await harness.handle({ ...signed, body: `${signed.body} ` });
      expect(status).toBe(401);
      expect(app.seen).toStrictEqual([]);
    },
  },
  {
    name: "a replayed request is refused: past the replay window with 401 on the application's clock, never resumed twice",
    run: async ({ harness, app, clock, target }: TransportCase): Promise<void> => {
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      if (target.replayWindow === undefined) {
        // a vendor that stamps no time: its redelivery is refused by its delivery id
        await harness.handle(signed);
        await harness.handle(signed);
        expectAnsweredBy({ harness, app, clock, target }, TransportUser.Authorized);
        return;
      }
      await clock.advance((target.replayWindow + seconds(1)) as Milliseconds);
      expect(await harness.handle(signed)).toBe(401);
      expect(app.seen).toStrictEqual([]);
    },
  },
  {
    name: "a valid webhook answer finds the pause's tenant by its id and resumes it once, as the verified actor",
    run: async (one: TransportCase): Promise<void> => {
      const signed = await one.harness.webhookRequest(answerBy(TransportUser.Authorized));
      const status = await one.harness.handle(signed);
      await one.harness.handle(signed);
      expect(status).toBeGreaterThanOrEqual(200);
      expect(status).toBeLessThan(300);
      expectAnsweredBy(one, TransportUser.Authorized);
      expect(one.app.queries.some((query) => query?.pauseId === TRANSPORT_PAUSE)).toBe(true);
    },
  },
  {
    name: "an answer of a person the target refuses is refused (a 4xx, never a 5xx) and nothing is recorded",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      const signed = await harness.webhookRequest(answerBy(TransportUser.Unauthorized));
      const status = await harness.handle(signed);
      expect(isClientError(status), `status ${String(status)}`).toBe(true);
      expect(app.recorded).toStrictEqual([]);
    },
  },
  {
    name: "NAT-free: an answer read with no inbound port reaches the application once, as the verified actor",
    run: async (one: TransportCase): Promise<void> => {
      const outcome = await one.harness.natFree(answerBy(TransportUser.Authorized));
      if (outcome === undefined) {
        expectAnsweredBy(one, TransportUser.Authorized);
        return;
      }
      expect([ChannelOutcomeKind.Decided, ChannelOutcomeKind.Replied]).toContain(outcome.kind);
      expect(Reflect.get(outcome, "actor")).toStrictEqual(
        one.harness.actorOf(TransportUser.Authorized),
      );
    },
  },
  {
    name: "NAT-free: the refused person's answer is refused by the application, or carried as that person for the core to refuse",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      const outcome = await harness.natFree(answerBy(TransportUser.Unauthorized));
      expect(app.recorded).toStrictEqual([]);
      if (outcome !== undefined)
        expect(Reflect.get(outcome, "actor")).toStrictEqual(
          harness.actorOf(TransportUser.Unauthorized),
        );
    },
  },
  {
    name: "a send that replaces a pause (ask.replaces) waits for its reply and takes the old message's buttons off",
    run: async ({ harness }: TransportCase): Promise<void> => {
      const outcome = await harness.channel.send({
        pauseId: TRANSPORT_PAUSE,
        input: { amount: 10 },
        trail: [
          {
            action: "opened",
            at: new Date("2026-01-05T09:00:00.000Z"),
            target: "refund-tool-approval",
          },
        ],
        replaces: { pauseId: "fedcba9876543210fedcba9876543210" },
      });
      expect(Reflect.get(outcome as object, "kind")).toBe(ChannelOutcomeKind.AwaitReply);
      expect(harness.isReplaced("fedcba9876543210fedcba9876543210")).toBe(true);
    },
  },
  twiceOnce("onPauseClosed", (channel, deliveryId) =>
    channel.onPauseClosed?.({
      ...notice(deliveryId),
      reason: PauseClosedReason.Answered,
      closedAt: new Date("2026-01-05T09:30:00.000Z"),
    }),
  ),
  twiceOnce("onPauseTimeoutChanged", (channel, deliveryId) =>
    channel.onPauseTimeoutChanged?.({
      ...notice(deliveryId),
      expiresAt: new Date("2026-01-06T09:00:00.000Z"),
    }),
  ),
  twiceOnce("onPauseExpiring", (channel, deliveryId) =>
    channel.onPauseExpiring?.({
      ...notice(deliveryId),
      expiresAt: new Date("2026-01-06T09:00:00.000Z"),
    }),
  ),
  twiceOnce("onPauseReassigned", (channel, deliveryId) =>
    channel.onPauseReassigned?.({
      ...notice(deliveryId),
      previousTarget: "refund-tool-approval",
      previousChannel: "refund-approval-channel",
      channel: "refund-approval-channel",
    }),
  ),
];
