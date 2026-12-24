import { expect } from "vitest";
import { ChannelOutcomeKind } from "../../channels/channel-outcome.js";
import { OtherBuildError } from "../../app/answer-verdict.js";
import { PauseError } from "../../core/error-families/pause-errors.js";
import { isAcknowledged } from "./channel-transport-answer.cases.js";
import {
  answerBy,
  expectPassingTold,
  type ChannelTransportCase,
  type TransportCase,
} from "./channel-transport-case.js";
import { TransportUser } from "./channel-transport-data.js";
import { expectNoRefusalTold } from "./channel-transport-refusals.js";

/**
 * An answer the application could not record is never lost (#1614): whatever failed, the webhook's 5xx has the vendor deliver
 * it again, and a listener with no inbound port reads it again in its next round.
 */

/** A failure and what makes it. */
type Failure = readonly [string, () => Error];

export const STORE_FAILURE: Failure = [
  "the store is unavailable",
  (): Error => new Error("the store is unavailable"),
];

/** What may fail and be gone at the next try, with nothing to tell the person yet. */
const PASSING_FAILURES: readonly Failure[] = [
  STORE_FAILURE,
  [
    "the pause was changed meanwhile",
    () => new PauseError.UpdateContended({ message: "the pause was changed meanwhile" }),
  ],
];

/** What the core answers on a build without the pause's channel: another instance may take the very same answer. */
export const otherBuilds = (): Error =>
  new PauseError.PermissionDenied({
    message: "the pause's channel is not in this build, the answer is refused",
    cause: new OtherBuildError("the channel is not in this build"),
  });

/** Nobody could say whether the person may answer, or what they wrote: they are told that the answer may still count. */
export const NOT_NOW_FAILURES: readonly Failure[] = [
  ["its build has no such channel", otherBuilds],
  [
    "the check of the person failed",
    (): Error =>
      new PauseError.PermissionDenied({
        message: "permitAnswer failed, the answer is refused",
        cause: new Error("the directory is unavailable"),
      }),
  ],
  [
    "the interpreter's service is down",
    (): Error =>
      new PauseError.UninterpretableReply({
        message: "the reply could not be read",
        cause: new Error("the service is unavailable"),
      }),
  ],
];

/** The transport was asked to take an answer it could not record: the vendor is told nothing of it. */
const redelivered = ([why, failure]: Failure): ChannelTransportCase => ({
  name: `an answer the application could not record (${why}) is a 5xx, and its redelivery is recorded once`,
  run: async (one: TransportCase): Promise<void> => {
    const { harness, app } = one;
    app.failWith(failure());
    const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
    const failed = await harness.handle(signed);
    expect(failed, "the vendor would never deliver the lost answer again").toBeGreaterThanOrEqual(
      500,
    );
    expect(app.recorded).toStrictEqual([]);
    expectPassingTold(one);
    expect(isAcknowledged(await harness.handle(signed))).toBe(true);
    expect(app.recorded).toHaveLength(1);
    expect(isAcknowledged(await harness.handle(signed))).toBe(true);
    expect(app.recorded).toHaveLength(1);
  },
});

/** The same with no inbound port: the round that failed may throw, or go on; the next one takes the answer. */
const readAgain = ([why, failure]: Failure): ChannelTransportCase => ({
  name: `NAT-free: an answer the application could not record (${why}) is recorded once by a later round`,
  run: async (one: TransportCase): Promise<void> => {
    const { harness, app } = one;
    app.failWith(failure());
    const outcome = await harness
      .natFree(answerBy(TransportUser.Authorized))
      .catch(() => undefined);
    // read by the channel's `poll()`: the core records it, and polls again when it cannot
    if (outcome !== undefined) {
      expect(outcome.kind).not.toBe(ChannelOutcomeKind.AwaitReply);
      expect(app.seen).toStrictEqual([]);
      return;
    }
    expect(app.recorded).toStrictEqual([]);
    expectPassingTold(one, true);
    await expectNoRefusalTold(one);
    await harness.natFreeAgain();
    expect(app.recorded, "the answer is lost").toHaveLength(1);
    await harness.natFreeAgain();
    expect(app.recorded).toHaveLength(1);
  },
});

/** The person is told, and the answer is delivered again. */
const notNow = ([why, failure]: Failure): readonly ChannelTransportCase[] => [
  {
    name: `an answer this instance cannot take now (${why}) is a 5xx, the person is told that it may still count, and the redelivery is recorded once`,
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      app.failWith(failure());
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      const status = await harness.handle(signed);
      expect(status, "an instance that has the channel never gets it").toBeGreaterThanOrEqual(500);
      expect(harness.told(), "the person waits and does not know why").toHaveLength(1);
      expect(isAcknowledged(await harness.handle(signed))).toBe(true);
      expect(app.recorded).toHaveLength(1);
    },
  },
  {
    name: `NAT-free: an answer this instance cannot take now (${why}) is recorded once by a later round`,
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      app.failWith(failure());
      const outcome = await harness
        .natFree(answerBy(TransportUser.Authorized))
        .catch(() => undefined);
      // read by the channel's `poll()`: a build without the channel never polls it
      if (outcome !== undefined) {
        expect(outcome.kind).not.toBe(ChannelOutcomeKind.AwaitReply);
        return;
      }
      expect(app.recorded).toStrictEqual([]);
      expect(harness.told(), "the person waits and does not know why").toHaveLength(1);
      await harness.natFreeAgain();
      expect(app.recorded, "the answer is lost").toHaveLength(1);
    },
  },
];

export const RETRY_CASES: readonly ChannelTransportCase[] = [
  ...NOT_NOW_FAILURES.flatMap(notNow),
  ...PASSING_FAILURES.map(redelivered),
  ...PASSING_FAILURES.map(readAgain),
];
