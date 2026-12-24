import { expect } from "vitest";
import { PauseError } from "../../core/error-families/pause-errors.js";
import { invalidDto } from "../../dto/errors.js";
import { PauseClosedReason } from "../../infrastructure/pause-record.js";
import { FakeTransportApp } from "./channel-transport-app.js";
import { answerBy, type TransportCase } from "./channel-transport-case.js";
import {
  TRANSPORT_CHANNEL,
  TRANSPORT_PAUSE,
  TRANSPORT_TENANT,
  TransportUser,
  type ChannelTransportHarness,
} from "./channel-transport-data.js";

/** What a refused person reads, and that nobody reads it of an answer that was not refused (#1614). */

/** What a reply must look like, as the application says. */
export const EXPECTED = "a line: note: <text>";

/** The refusals a person reads something different of: what they may do about each is not the same. */
export const TOLD_REFUSALS: readonly (() => Error)[] = [
  (): Error =>
    new PauseError.Closed({
      pauseId: TRANSPORT_PAUSE,
      tenantId: TRANSPORT_TENANT,
      reason: PauseClosedReason.Answered,
    }),
  (): Error => new PauseError.PermissionDenied({ message: "only an assignee may answer it" }),
  (): Error =>
    invalidDto({ dto: "RefundDecisionDto", issues: [{ path: "approved", reason: "missing" }] }),
  (): Error =>
    new PauseError.UninterpretableReply({ message: "the reply is not read", expected: EXPECTED }),
];

/** All that a person reads when the application refuses their answer with `refusal`, given by `answer` on a transport of its own. */
async function heardOf(
  one: TransportCase,
  refusal: Error,
  answer: (harness: ChannelTransportHarness) => Promise<unknown>,
): Promise<readonly string[]> {
  const app = new FakeTransportApp(one.clock);
  const harness = await one.target.harness({
    app,
    clock: one.clock,
    channel: TRANSPORT_CHANNEL,
    isTenantNamed: true,
  });
  try {
    app.recordExternalRef(harness.externalRef);
    app.refuse(harness.actorOf(TransportUser.Unauthorized).id);
    app.failWith(refusal);
    await answer(harness);
    return [...harness.told()];
  } finally {
    await harness.close?.();
  }
}

const byWebhook = async (harness: ChannelTransportHarness): Promise<unknown> =>
  harness.handle(await harness.webhookRequest(answerBy(TransportUser.Authorized)));

/** A round that refuses may throw; one that hands the answer to the core tells nobody. */
const byRound = (harness: ChannelTransportHarness): Promise<unknown> =>
  harness.natFree(answerBy(TransportUser.Authorized)).catch(() => undefined);

/** What a person reads when the application refuses their answer with `refusal`, by webhook. */
export async function toldOf(one: TransportCase, refusal: Error): Promise<string> {
  const told = await heardOf(one, refusal, byWebhook);
  expect(told, "the refused person was told nothing, or twice").toHaveLength(1);
  return told[0] ?? "";
}

/** Nothing the person read of an answer that counts is a text of a refusal, by webhook or NAT-free. */
export async function expectNoRefusalTold(one: TransportCase): Promise<void> {
  const refusals: string[] = [];
  for (const refusal of TOLD_REFUSALS)
    refusals.push(await toldOf(one, refusal()), ...(await heardOf(one, refusal(), byRound)));
  for (const text of one.harness.told())
    expect(refusals, "the answer counts, and the person reads that it was refused").not.toContain(
      text,
    );
}
