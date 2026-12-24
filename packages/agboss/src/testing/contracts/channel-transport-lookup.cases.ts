import { expect } from "vitest";
import {
  answerBy,
  expectPassingTold,
  type ChannelTransportCase,
  type TransportCase,
} from "./channel-transport-case.js";
import { isAcknowledged } from "./channel-transport-answer.cases.js";
import { pastTheRetries } from "./channel-transport-give-up.cases.js";
import {
  EXPECTED,
  expectNoRefusalTold,
  TOLD_REFUSALS,
  toldOf,
} from "./channel-transport-refusals.js";
import { otherBuilds, STORE_FAILURE } from "./channel-transport-retry.cases.js";
import { TRANSPORT_PAUSE, TransportUser } from "./channel-transport-data.js";

/** Whose pause an answer is for, when the lookup finds another channel's or two (#1520), and what a refused person reads. */

/** What a person reads of an answer this instance cannot take now, and another one may. */
const TOLD_NOT_NOW = otherBuilds;

/** What the store's reply is when the connection broke after its write. */
const lostReply = STORE_FAILURE[1];

/** An answer the application recorded and then failed: the person must not read that it was refused. */
const RECORDED_CASES: readonly ChannelTransportCase[] = [
  {
    name: "an answer that was recorded before the application failed is a 5xx, its person reads of no refusal, and its redelivery is acknowledged",
    run: async (one: TransportCase): Promise<void> => {
      const { harness, app } = one;
      app.recordThenFailWith(lostReply());
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      expect(await harness.handle(signed)).toBeGreaterThanOrEqual(500);
      expectPassingTold(one);
      await expectNoRefusalTold(one);
      expect(isAcknowledged(await harness.handle(await harness.redelivery(signed)))).toBe(true);
      expect(app.recorded).toHaveLength(1);
    },
  },
  {
    name: "an answer that was recorded before the application failed, past ANSWER_RETRY_FOR: the person reads that nobody could confirm it, never a refusal",
    run: async (one: TransportCase): Promise<void> => {
      const { harness, app } = one;
      app.failWith(lostReply());
      app.recordThenFailWith(lostReply());
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      expect(await harness.handle(signed)).toBeGreaterThanOrEqual(500);
      await pastTheRetries(one);
      expect(isAcknowledged(await harness.handle(await harness.redelivery(signed)))).toBe(true);
      expect(app.recorded).toHaveLength(1);
      const allowed = one.target.neverRedelivers === true ? [1, 2] : [1];
      expect(allowed).toContain(harness.told().length);
      await expectNoRefusalTold(one);
    },
  },
];

export const LOOKUP_CASES: readonly ChannelTransportCase[] = [
  ...RECORDED_CASES,
  {
    name: "an answer to a pause asked through another channel is acknowledged with a 2xx and never reaches the application",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      app.moveToChannel("another-channel");
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      const status = await harness.handle(signed);
      expect(status, "the vendor would deliver it again").toBeLessThan(500);
      expect(app.seen).toStrictEqual([]);
    },
  },
  {
    name: "two open pauses with one externalRef: an answer found by the message alone answers neither",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      app.addTwin();
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      expect(await harness.handle(signed)).toBeLessThan(500);
      // a request that carries the pause's id says which one it means
      const isById = app.lookups.some(({ filter }) => filter.pauseId !== undefined);
      const answered = app.seen.map((seen) => seen.request.pauseId);
      expect(answered).toStrictEqual(isById ? [TRANSPORT_PAUSE] : []);
    },
  },
  {
    name: "a refused person is told why, in words of their own for each reason, and what a reply must look like",
    run: async (one: TransportCase): Promise<void> => {
      const told: string[] = [];
      for (const refusal of TOLD_REFUSALS) told.push(await toldOf(one, refusal()));
      expect(new Set(told).size, `two reasons read the same: ${told.join(" | ")}`).toBe(
        TOLD_REFUSALS.length,
      );
      expect(told.at(-1)).toContain(EXPECTED);
      expect(told, "nobody refused this person or their answer").not.toContain(
        await toldOf(one, TOLD_NOT_NOW()),
      );
    },
  },
];
