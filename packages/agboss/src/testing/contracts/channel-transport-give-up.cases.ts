import { expect } from "vitest";
import { isNotNow } from "../../app/answer-verdict.js";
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
import { expectNoRefusalTold } from "./channel-transport-refusals.js";
import { NOT_NOW_FAILURES, otherBuilds, STORE_FAILURE } from "./channel-transport-retry.cases.js";

/**
 * An answer that is never taken is not asked for again for ever (#1614): a vendor slows down or switches off a webhook that keeps
 * failing, and one pause would take every other answer with it. After `ANSWER_RETRY_FOR` the transport acknowledges it and the
 * person knows. And an answer to a pause of a channel this build no longer has is never dropped in silence.
 */

const FORMER_CHANNEL = "former-transport-channel";

const FAILURES = [...NOT_NOW_FAILURES, STORE_FAILURE] as const;

export const pastTheRetries = ({ clock }: TransportCase): Promise<void> =>
  clock.advance(seconds(ANSWER_RETRY_FOR / 1000 + 1));

/**
 * The person's texts of an answer nobody could confirm: that it may still count, where they were told so, and then that nobody knows.
 * Where the vendor never delivers again, one honest text may do for both moments of a failure that may pass.
 */
function expectToldOnceEach({ harness, target }: TransportCase, failure: Error): void {
  const told = harness.told();
  const once = target.neverRedelivers === true ? [1, 2] : [1];
  expect(
    isNotNow(failure) ? [2] : once,
    "the person was told nothing, or at every delivery",
  ).toContain(told.length);
  expect(new Set(told).size, "one text says both that it may still count and that it may not").toBe(
    told.length,
  );
}

const givesUp = ([why, failure]: (typeof FAILURES)[number]): ChannelTransportCase => ({
  name: `an answer that is never taken (${why}) is acknowledged after ANSWER_RETRY_FOR, and the person is told once that nobody could confirm it`,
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
    expectToldOnceEach(one, failure());
  },
});

const givesUpReading = ([why, failure]: (typeof FAILURES)[number]): ChannelTransportCase => ({
  name: `NAT-free: an answer that is never taken (${why}) is let go after ANSWER_RETRY_FOR, and the person is told once that nobody could confirm it`,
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
    await harness.natFreeAgain();
    await pastTheRetries(one);
    await harness.natFreeAgain();
    const { length } = app.seen;
    await harness.natFreeAgain();
    expect(app.seen, "the answer is tried for ever").toHaveLength(length);
    expect(app.recorded).toStrictEqual([]);
    expectToldOnceEach(one, failure());
    await expectNoRefusalTold(one);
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
      expectToldOnceEach(one, otherBuilds());
      expect(app.seen).toStrictEqual([]);
    },
  },
];

export const GIVE_UP_CASES: readonly ChannelTransportCase[] = [
  ...FAILURES.map(givesUp),
  ...FAILURES.map(givesUpReading),
  ...FORMER_CASES,
];
