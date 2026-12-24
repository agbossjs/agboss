import { expect } from "vitest";
import { ANSWER_RETRY_FOR } from "../../app/channel-answers.js";
import { ChannelOutcomeKind } from "../../channels/channel-outcome.js";
import { seconds } from "../../units/index.js";
import { isAcknowledged } from "./channel-transport-answer.cases.js";
import {
  answerBy,
  type ChannelTransportCase,
  type TransportCase,
} from "./channel-transport-case.js";
import { TRANSPORT_CHANNEL, TransportUser } from "./channel-transport-data.js";
import { NOT_NOW_FAILURES, STORE_FAILURE } from "./channel-transport-retry.cases.js";

/**
 * An answer that is never taken is not asked for again for ever (#1614): a vendor slows down or switches off a webhook that keeps
 * failing, and one pause would take every other answer with it. After `ANSWER_RETRY_FOR` the transport acknowledges it and the
 * person knows. And an answer to a pause of a channel this build no longer has is never dropped in silence.
 */

const FORMER_CHANNEL = "former-transport-channel";

const FAILURES = [...NOT_NOW_FAILURES, STORE_FAILURE] as const;

const pastTheRetries = ({ clock }: TransportCase): Promise<void> =>
  clock.advance(seconds(ANSWER_RETRY_FOR / 1000 + 1));

const givesUp = ([why, failure]: (typeof FAILURES)[number]): ChannelTransportCase => ({
  name: `an answer that is never taken (${why}) is acknowledged after ANSWER_RETRY_FOR, and the person is told once`,
  run: async (one: TransportCase): Promise<void> => {
    const { harness, app } = one;
    for (let tries = 0; tries < 4; tries += 1) app.failWith(failure());
    const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
    expect(await harness.handle(signed)).toBeGreaterThanOrEqual(500);
    expect(await harness.handle(await harness.redelivery(signed))).toBeGreaterThanOrEqual(500);
    await pastTheRetries(one);
    const last = await harness.redelivery(signed);
    expect(
      isAcknowledged(await harness.handle(last)),
      "one pause fails the webhook for as long as the vendor delivers",
    ).toBe(true);
    expect(app.recorded).toStrictEqual([]);
    expect(harness.told(), "the person was told nothing, or at every delivery").toHaveLength(1);
  },
});

const givesUpReading = ([why, failure]: (typeof FAILURES)[number]): ChannelTransportCase => ({
  name: `NAT-free: an answer that is never taken (${why}) is let go after ANSWER_RETRY_FOR, and the person is told once`,
  run: async (one: TransportCase): Promise<void> => {
    const { harness, app } = one;
    for (let tries = 0; tries < 4; tries += 1) app.failWith(failure());
    const outcome = await harness
      .natFree(answerBy(TransportUser.Authorized))
      .catch(() => undefined);
    // read by the channel's `poll()`: the core records it, and no vendor waits
    if (outcome !== undefined) {
      expect(outcome.kind).not.toBe(ChannelOutcomeKind.AwaitReply);
      return;
    }
    await pastTheRetries(one);
    await harness.natFreeAgain();
    const { length } = app.seen;
    await harness.natFreeAgain();
    expect(app.seen, "the answer is tried for ever").toHaveLength(length);
    expect(app.recorded).toStrictEqual([]);
    expect(harness.told(), "the person was told nothing, or at every round").toHaveLength(1);
  },
});

const FORMER_CASES: readonly ChannelTransportCase[] = [
  {
    name: "an answer to a pause of a channel this build no longer has is a 5xx, the person is told, and an instance that has it records the redelivery",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      app.renameChannelFrom(FORMER_CHANNEL);
      const status = await harness.handle(signed);
      expect(status, "the answer is lost").toBeGreaterThanOrEqual(500);
      expect(harness.told(), "the person's answer went nowhere, in silence").toHaveLength(1);
      app.moveToChannel(TRANSPORT_CHANNEL);
      expect(isAcknowledged(await harness.handle(await harness.redelivery(signed)))).toBe(true);
      expect(app.recorded).toHaveLength(1);
    },
  },
  {
    name: "an answer to a pause of a channel no instance has any more is acknowledged after ANSWER_RETRY_FOR",
    run: async (one: TransportCase): Promise<void> => {
      const { harness, app } = one;
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      app.renameChannelFrom(FORMER_CHANNEL);
      expect(await harness.handle(signed)).toBeGreaterThanOrEqual(500);
      await pastTheRetries(one);
      expect(isAcknowledged(await harness.handle(await harness.redelivery(signed)))).toBe(true);
      expect(harness.told()).toHaveLength(1);
      expect(app.seen).toStrictEqual([]);
    },
  },
];

export const GIVE_UP_CASES: readonly ChannelTransportCase[] = [
  ...FAILURES.map(givesUp),
  ...FAILURES.map(givesUpReading),
  ...FORMER_CASES,
];
