import { expect } from "vitest";
import { assertTakesChannelAnswers } from "../../app/channel-answers.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { PauseError } from "../../core/error-families/pause-errors.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { invalidDto } from "../../dto/errors.js";
import { PauseClosedReason } from "../../infrastructure/pause-record.js";
import { FakeTransportApp } from "./channel-transport-app.js";
import {
  answerBy,
  type ChannelTransportCase,
  type TransportCase,
} from "./channel-transport-case.js";
import { TRANSPORT_PAUSE, TRANSPORT_TENANT, TransportUser } from "./channel-transport-data.js";

/**
 * How a transport acknowledges an answer (#1614): a 2xx for one that is recorded or refused for good — a redelivery would
 * change nothing, the person is told instead — a 5xx for a failure a redelivery may outlive, and that redelivery taken; and
 * no start on an instance whose recorded answers nobody continues.
 */

const isAcknowledged = (status: number): boolean => status >= 200 && status < 300;

function expectAcknowledged(status: number, { app }: TransportCase): void {
  expect(
    isAcknowledged(status),
    `status ${String(status)}: the vendor would deliver it again`,
  ).toBe(true);
  expect(app.recorded).toStrictEqual([]);
}

/** A refusal of the core that no redelivery changes. */
const refusedForGood = (what: string, refusal: () => Error): ChannelTransportCase => ({
  name: `${what} is acknowledged with a 2xx and nothing is recorded`,
  run: async (one: TransportCase): Promise<void> => {
    one.app.failWith(refusal());
    const signed = await one.harness.webhookRequest(answerBy(TransportUser.Authorized));
    expectAcknowledged(await one.harness.handle(signed), one);
    expect(one.app.seen, "the answer never reached the application").toHaveLength(1);
  },
});

/** Whether the transport's start, or at the latest its first request, is refused with the core's own error. */
async function startErrorOf(one: TransportCase, app: FakeTransportApp): Promise<unknown> {
  try {
    const harness = await one.target.harness({ app, clock: one.clock });
    try {
      app.recordExternalRef(harness.externalRef);
      app.refuse(harness.actorOf(TransportUser.Unauthorized).id);
      await harness.handle(await harness.webhookRequest(answerBy(TransportUser.Authorized)));
    } finally {
      await harness.close?.();
    }
  } catch (error) {
    return error;
  }
  return undefined;
}

export const ANSWER_CASES: readonly ChannelTransportCase[] = [
  {
    name: "an answer of a person the target refuses is acknowledged with a 2xx and nothing is recorded",
    run: async (one: TransportCase): Promise<void> => {
      const signed = await one.harness.webhookRequest(answerBy(TransportUser.Unauthorized));
      expectAcknowledged(await one.harness.handle(signed), one);
    },
  },
  refusedForGood(
    "an answer to a closed pause",
    () =>
      new PauseError.Closed({
        pauseId: TRANSPORT_PAUSE,
        tenantId: TRANSPORT_TENANT,
        reason: PauseClosedReason.Expired,
      }),
  ),
  refusedForGood(
    "an answer to a pause that is gone",
    () => new PauseError.UnknownPause({ message: "the tenant has no such pause" }),
  ),
  {
    name: "an answer to a pause no lookup finds is acknowledged with a 2xx and nothing is recorded",
    run: async (one: TransportCase): Promise<void> => {
      const signed = await one.harness.webhookRequest(answerBy(TransportUser.Authorized));
      one.app.forgetPause();
      expectAcknowledged(await one.harness.handle(signed), one);
    },
  },
  refusedForGood("a value the pause does not take", () =>
    invalidDto({ dto: "RefundDecisionDto", issues: [{ path: "approved", reason: "is missing" }] }),
  ),
  refusedForGood(
    "a reply nobody can read",
    () =>
      new PauseError.UninterpretableReply({
        message: "the reply is not what the pause waits for",
        expected: "a plain value: true or false",
      }),
  ),
  refusedForGood(
    "an answer while an operator holds the execution",
    () => new ExecutionError.Held({ message: "the execution is held by the framework" }),
  ),
  {
    name: "an answer the application could not record is a 5xx, and its redelivery is recorded once",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      app.failWith(new Error("the store is unavailable"));
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      const failed = await harness.handle(signed);
      expect(failed, "the vendor would never deliver the lost answer again").toBeGreaterThanOrEqual(
        500,
      );
      expect(app.recorded).toStrictEqual([]);
      expect(isAcknowledged(await harness.handle(signed))).toBe(true);
      expect(app.recorded).toHaveLength(1);
      expect(isAcknowledged(await harness.handle(signed))).toBe(true);
      expect(app.recorded).toHaveLength(1);
    },
  },
  {
    name: "a listener does not start on an instance whose recorded answers nobody continues (assertTakesChannelAnswers)",
    run: async (one: TransportCase): Promise<void> => {
      const app = new FakeTransportApp(one.clock, { unansweredWhy: "no worker shares its stores" });
      expect(() => {
        assertTakesChannelAnswers(app);
      }).toThrow(ConfigError.Option);
      expect(await startErrorOf(one, app)).toBeInstanceOf(ConfigError.Option);
      expect(app.seen).toStrictEqual([]);
    },
  },
];
