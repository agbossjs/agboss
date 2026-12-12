/**
 * #1520 — `channelTransportContract`: a reference transport passes it in both NAT-free shapes, an application of
 * `createApp` is what a transport takes (`ChannelTransportApp`), and every rule bites — a transport that leaves one out
 * fails the case that names it.
 */
import { describe, expect, it } from "vitest";
import type { AnyTenantApp } from "../../../src/app/types.js";
import { TEST_START, VirtualClock } from "../../../src/testing/clock.js";
import { FakeTransportApp } from "../../../src/testing/contracts/channel-transport-app.js";
import { CHANNEL_TRANSPORT_CASES } from "../../../src/testing/contracts/channel-transport.cases.js";
import {
  channelTransportContract,
  TransportUser,
  type ChannelTransportApp,
} from "../../../src/testing/contracts/index.js";
import type { App } from "../../../src/app/types.js";
import type { TenantContextBranded } from "../../../src/app/tenant-args.js";
import { REPLAY_WINDOW, referenceHarness, type Flaws } from "./support/reference-transport.js";

channelTransportContract({
  name: "reference, resumes itself",
  replayWindow: REPLAY_WINDOW,
  harness: ({ app, clock }) => referenceHarness(app, clock),
});

channelTransportContract({
  name: "reference, polls through its channel",
  replayWindow: REPLAY_WINDOW,
  harness: ({ app, clock }) => referenceHarness(app, clock, { pollsThroughChannel: true }),
});

channelTransportContract({
  name: "reference, no timestamp (deduplicated by delivery id)",
  harness: ({ app, clock }) => referenceHarness(app, clock, { skipsWindow: true }),
});

/** Runs the case named `name` on a reference transport with `flaws`: whether it passed. */
async function passes(name: string, flaws: Flaws, hasWindow = true): Promise<boolean> {
  const found = CHANNEL_TRANSPORT_CASES.find((one) => one.name.startsWith(name));
  if (found === undefined) throw new Error(`no case ${name}`);
  const clock = new VirtualClock(new Date(TEST_START));
  const app = new FakeTransportApp();
  const harness = referenceHarness(app, clock, flaws);
  app.refuse(harness.actorOf(TransportUser.Unauthorized).id);
  const target = {
    name: "sabotaged",
    ...(hasWindow ? { replayWindow: REPLAY_WINDOW } : {}),
    harness: () => harness,
  };
  return found.run({ harness, app, clock, target }).then(
    () => true,
    () => false,
  );
}

describe("the channel transport contract bites", () => {
  it.each<[string, Flaws]>([
    ["a tampered request", { skipsSignature: true }],
    ["a replayed request", { skipsWindow: true }],
    ["a valid webhook answer", { skipsTenantLookup: true }],
    ["a valid webhook answer", { forgetsActor: true }],
    ["a valid webhook answer", { skipsDeliveryDedupe: true, skipsWindow: true }],
    ["an answer of a person the target refuses", { failsOnRefusal: true }],
    ["NAT-free: an answer read", { forgetsActor: true }],
    ["a send that replaces", { keepsReplaced: true }],
    ["onPauseClosed delivered twice", { skipsNoticeDedupe: true }],
    ["onPauseTimeoutChanged delivered twice", { skipsNoticeDedupe: true }],
    ["onPauseExpiring delivered twice", { skipsNoticeDedupe: true }],
    ["onPauseReassigned delivered twice", { skipsNoticeDedupe: true }],
  ])("%s fails a transport with %j", async (name, flaws) => {
    expect(await passes(name, {})).toBe(true);
    expect(await passes(name, flaws)).toBe(false);
  });

  it("a vendor that stamps no time still has its redelivery refused, by its delivery id", async () => {
    expect(await passes("a replayed request", { skipsWindow: true }, false)).toBe(true);
    expect(
      await passes("a replayed request", { skipsWindow: true, skipsDeliveryDedupe: true }, false),
    ).toBe(false);
  });

  it("the fake application refuses every answer until the refused person is named (fail closed)", async () => {
    const app = new FakeTransportApp();
    await expect(
      app.resume(
        { pauseId: "0123456789abcdef0123456789abcdef", decision: {} },
        {
          tenantId: "tenant-7",
          actor: { id: "anyone" },
        },
      ),
    ).rejects.toMatchObject({ code: "pause.permission-denied" });
    expect(app.recorded).toStrictEqual([]);
  });

  it("an application of createApp, tenanted or not, is a ChannelTransportApp", () => {
    const untenanted = (app: AnyTenantApp): ChannelTransportApp => app;
    const tenanted = (app: App<TenantContextBranded<true>>): ChannelTransportApp => app;
    expect([untenanted, tenanted]).toHaveLength(2);
  });
});
