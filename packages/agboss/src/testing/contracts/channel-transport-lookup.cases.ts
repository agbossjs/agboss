import { expect } from "vitest";
import { PauseError } from "../../core/error-families/pause-errors.js";
import { invalidDto } from "../../dto/errors.js";
import { PauseClosedReason } from "../../infrastructure/pause-record.js";
import { FakeTransportApp } from "./channel-transport-app.js";
import {
  answerBy,
  type ChannelTransportCase,
  type TransportCase,
} from "./channel-transport-case.js";
import { otherBuilds } from "./channel-transport-retry.cases.js";
import {
  TRANSPORT_CHANNEL,
  TRANSPORT_PAUSE,
  TRANSPORT_TENANT,
  TransportUser,
} from "./channel-transport-data.js";

/** Whose pause an answer is for, when the lookup finds another channel's or two (#1520), and what a refused person reads. */

const EXPECTED = "a line: note: <text>";

/** The refusals a person reads something different of: what they may do about each is not the same. */
const TOLD_REFUSALS: readonly (() => Error)[] = [
  () =>
    new PauseError.Closed({
      pauseId: TRANSPORT_PAUSE,
      tenantId: TRANSPORT_TENANT,
      reason: PauseClosedReason.Answered,
    }),
  () => new PauseError.PermissionDenied({ message: "only an assignee may answer it" }),
  () => invalidDto({ dto: "RefundDecisionDto", issues: [{ path: "approved", reason: "missing" }] }),
  () =>
    new PauseError.UninterpretableReply({ message: "the reply is not read", expected: EXPECTED }),
];

/** What a person reads of an answer this instance cannot take now, and another one may. */
const TOLD_NOT_NOW = otherBuilds;

/** What a person reads when the application refuses their answer with `refusal`, on a transport of its own. */
async function toldOf(one: TransportCase, refusal: Error): Promise<string> {
  const app = new FakeTransportApp(one.clock);
  const harness = await one.target.harness({ app, clock: one.clock, channel: TRANSPORT_CHANNEL });
  try {
    app.recordExternalRef(harness.externalRef);
    app.refuse(harness.actorOf(TransportUser.Unauthorized).id);
    app.failWith(refusal);
    await harness.handle(await harness.webhookRequest(answerBy(TransportUser.Authorized)));
    expect(harness.told(), "the refused person was told nothing, or twice").toHaveLength(1);
    return harness.told()[0] ?? "";
  } finally {
    await harness.close?.();
  }
}

export const LOOKUP_CASES: readonly ChannelTransportCase[] = [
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
