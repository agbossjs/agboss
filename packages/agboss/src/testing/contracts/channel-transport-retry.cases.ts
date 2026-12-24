import { expect } from "vitest";
import { ChannelOutcomeKind } from "../../channels/channel-outcome.js";
import { PauseError } from "../../core/error-families/pause-errors.js";
import { isAcknowledged } from "./channel-transport-answer.cases.js";
import {
  answerBy,
  type ChannelTransportCase,
  type TransportCase,
} from "./channel-transport-case.js";
import { TransportUser } from "./channel-transport-data.js";

/**
 * An answer the application could not record is never lost (#1614): whatever failed, the webhook's 5xx has the vendor deliver
 * it again, and a listener with no inbound port reads it again in its next round.
 */

/** What may fail and be gone at the next try: none of them says a word about the person or the answer. */
const PASSING_FAILURES: readonly (readonly [string, () => Error])[] = [
  ["the store is unavailable", () => new Error("the store is unavailable")],
  [
    "the pause was changed meanwhile",
    () => new PauseError.UpdateContended({ message: "the pause was changed meanwhile" }),
  ],
  [
    "the check of the person failed",
    () =>
      new PauseError.PermissionDenied({
        message: "permitAnswer failed, the answer is refused",
        cause: new Error("the directory is unavailable"),
      }),
  ],
  [
    "the interpreter's service is down",
    () =>
      new PauseError.UninterpretableReply({
        message: "the reply could not be read",
        cause: new Error("the service is unavailable"),
      }),
  ],
];

/** The transport was asked to take an answer it could not record: the vendor is told nothing of it. */
const redelivered = ([why, failure]: (typeof PASSING_FAILURES)[number]): ChannelTransportCase => ({
  name: `an answer the application could not record (${why}) is a 5xx, and its redelivery is recorded once`,
  run: async ({ harness, app }: TransportCase): Promise<void> => {
    app.failWith(failure());
    const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
    const failed = await harness.handle(signed);
    expect(failed, "the vendor would never deliver the lost answer again").toBeGreaterThanOrEqual(
      500,
    );
    expect(app.recorded).toStrictEqual([]);
    expect(harness.told(), "the person was told their answer was refused").toStrictEqual([]);
    expect(isAcknowledged(await harness.handle(signed))).toBe(true);
    expect(app.recorded).toHaveLength(1);
    expect(isAcknowledged(await harness.handle(signed))).toBe(true);
    expect(app.recorded).toHaveLength(1);
  },
});

/** The same with no inbound port: the round that failed may throw, or go on; the next one takes the answer. */
const readAgain = ([why, failure]: (typeof PASSING_FAILURES)[number]): ChannelTransportCase => ({
  name: `NAT-free: an answer the application could not record (${why}) is recorded once by a later round`,
  run: async ({ harness, app }: TransportCase): Promise<void> => {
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
    expect(harness.told(), "the person was told their answer was refused").toStrictEqual([]);
    await harness.natFreeAgain();
    expect(app.recorded, "the answer is lost").toHaveLength(1);
    await harness.natFreeAgain();
    expect(app.recorded).toHaveLength(1);
  },
});

export const RETRY_CASES: readonly ChannelTransportCase[] = [
  ...PASSING_FAILURES.map(redelivered),
  ...PASSING_FAILURES.map(readAgain),
];
