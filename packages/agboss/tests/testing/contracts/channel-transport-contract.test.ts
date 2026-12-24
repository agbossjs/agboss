/**
 * #1520 — `channelTransportContract`: a reference transport passes it in both NAT-free shapes, an application of
 * `createApp` is what a transport takes (`ChannelTransportApp`), and every rule bites — a transport that leaves one out
 * fails the case that names it.
 */
import { describe, expect, it } from "vitest";
import { findChannelPauses } from "../../../src/channel-transport.js";
import { Clock } from "../../../src/infrastructure/clock.js";
import { Logger, LogLevel } from "../../../src/infrastructure/logger.js";
import { RateLimitRepository } from "../../../src/infrastructure/rate-limit.repository.js";
import { seconds } from "../../../src/units/index.js";
import type { AnyTenantApp } from "../../../src/app/types.js";
import { TEST_START, VirtualClock } from "../../../src/testing/clock.js";
import { FakeTransportApp } from "../../../src/testing/contracts/channel-transport-app.js";
import { CHANNEL_TRANSPORT_CASES } from "../../../src/testing/contracts/channel-transport.cases.js";
import {
  channelTransportContract,
  TRANSPORT_CHANNEL,
  TRANSPORT_PAUSE,
  TransportUser,
  type ChannelTransportApp,
  type ChannelTransportContext,
} from "../../../src/testing/contracts/index.js";
import type { App } from "../../../src/app/types.js";
import type { TenantContextBranded } from "../../../src/app/tenant-args.js";
import {
  REPLAY_WINDOW,
  referenceHarness,
  SECRET_HEADER,
  type Flaws,
} from "./support/reference-transport.js";

channelTransportContract({
  name: "reference, answers itself",
  replayWindow: REPLAY_WINDOW,
  harness: ({ app, clock, channel, isTenantNamed }) =>
    referenceHarness(app, clock, {}, channel, isTenantNamed),
});

channelTransportContract({
  name: "reference, polls through its channel",
  replayWindow: REPLAY_WINDOW,
  harness: ({ app, clock, channel, isTenantNamed }) =>
    referenceHarness(app, clock, { pollsThroughChannel: true }, channel, isTenantNamed),
});

channelTransportContract({
  name: "reference, no timestamp (deduplicated by delivery id)",
  harness: ({ app, clock, channel, isTenantNamed }) =>
    referenceHarness(app, clock, { skipsWindow: true }, channel, isTenantNamed),
});

channelTransportContract({
  name: "reference, a shared-secret header instead of a signature",
  secretHeader: SECRET_HEADER,
  harness: ({ app, clock, channel, isTenantNamed }) =>
    referenceHarness(app, clock, { usesSecretHeader: true }, channel, isTenantNamed),
});

channelTransportContract({
  name: "reference, a vendor that never delivers again",
  replayWindow: REPLAY_WINDOW,
  neverRedelivers: true,
  harness: ({ app, clock, channel, isTenantNamed }) =>
    referenceHarness(app, clock, { tellsAtOnce: true }, channel, isTenantNamed),
});

/** Runs the case named `name` on a reference transport with `flaws`: whether it passed. */
async function passes(
  name: string,
  flaws: Flaws,
  options: {
    readonly hasWindow?: boolean;
    readonly secretHeader?: string;
    readonly neverRedelivers?: true;
  } = {},
): Promise<boolean> {
  const { hasWindow = true, secretHeader, neverRedelivers } = options;
  const found = CHANNEL_TRANSPORT_CASES.find((one) => one.name.startsWith(name));
  if (found === undefined) throw new Error(`no case ${name}`);
  const clock = new VirtualClock(new Date(TEST_START));
  const app = new FakeTransportApp(clock);
  const harness = referenceHarness(app, clock, flaws);
  app.refuse(harness.actorOf(TransportUser.Unauthorized).id);
  app.recordExternalRef(harness.externalRef);
  const target = {
    name: "sabotaged",
    ...(hasWindow ? { replayWindow: REPLAY_WINDOW } : {}),
    ...(secretHeader === undefined ? {} : { secretHeader }),
    ...(neverRedelivers === undefined ? {} : { neverRedelivers }),
    harness: (context: ChannelTransportContext) =>
      referenceHarness(context.app, context.clock, flaws, context.channel, context.isTenantNamed),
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
    ["an answer to a closed pause", { failsOnRefusal: true }],
    ["an answer to a pause that is gone", { failsOnRefusal: true }],
    ["an answer to a pause no lookup finds", { refusesUnknownPause: true }],
    ["a value the pause does not take", { failsOnRefusal: true }],
    ["a reply nobody can read", { failsOnRefusal: true }],
    ["an answer while an operator holds", { failsOnRefusal: true }],
    ["an answer this instance cannot take now", { acknowledgesNotNow: true }],
    ["an answer this instance cannot take now", { tellsNothing: true }],
    ["an answer this instance cannot take now", { remembersFailedDelivery: true }],
    ["NAT-free: an answer this instance cannot take now", { acknowledgesNotNow: true }],
    ["NAT-free: an answer this instance cannot take now", { tellsNothing: true }],
    ["NAT-free: an answer this instance cannot take now", { dropsFailedRound: true }],
    ["an answer the application could not record (the store", { swallowsFailure: true }],
    ["an answer the application could not record (the store", { remembersFailedDelivery: true }],
    ["an answer the application could not record (the pause was", { acknowledgesTyped: true }],
    ["NAT-free: an answer the application could not record (the store", { dropsFailedRound: true }],
    ["NAT-free: an answer the application could not record (the store", { swallowsFailure: true }],
    [
      "NAT-free: an answer the application could not record (the pause was",
      { acknowledgesTyped: true },
    ],
    ["an answer this instance cannot take now (the check", { acknowledgesNotNow: true }],
    ["an answer this instance cannot take now (the interpreter", { tellsNothing: true }],
    ["NAT-free: an answer this instance cannot take now (the check", { dropsFailedRound: true }],
    ["an answer that is never taken (its build", { retriesForEver: true }],
    ["an answer that is never taken (the check", { tellsEveryDelivery: true }],
    ["an answer that is never taken (the store", { retriesForEver: true }],
    ["NAT-free: an answer that is never taken (its build", { retriesForEver: true }],
    ["NAT-free: an answer that is never taken (the check", { tellsEveryDelivery: true }],
    ["an answer that is never taken (the check", { tellsUnconfirmedAlike: true }],
    ["an answer that is never taken (the check", { tellsFirstTextOnly: true }],
    ["NAT-free: an answer that is never taken (the check", { tellsUnconfirmedAlike: true }],
    ["NAT-free: an answer that is never taken (the check", { tellsFirstTextOnly: true }],
    ["an answer to a pause of a channel no instance has", { tellsFirstTextOnly: true }],
    ["an answer that was recorded before the application failed is", { tellsPassingFailure: true }],
    ["an answer that was recorded before the application failed is", { swallowsFailure: true }],
    [
      "an answer that was recorded before the application failed, past",
      { tellsUnconfirmedAsRefused: true },
    ],
    ["an answer that was recorded before the application failed, past", { tellsNothing: true }],
    ["an answer to a pause of a channel this build no longer has", { swallowsLookupRefusal: true }],
    ["an answer to a pause of a channel this build no longer has", { tellsNothing: true }],
    ["an answer to a pause of a channel no instance has", { retriesForEver: true }],
    ["an answer to a pause asked through another channel", { triesOtherChannels: true }],
    ["two open pauses with one externalRef", { looksUpByMessage: true, takesFirstFound: true }],
    ["a refused person is told why", { tellsNothing: true }],
    ["a refused person is told why", { tellsOneText: true }],
    ["a listener does not start", { skipsStartCheck: true }],
    ["a listener that names no tenant", { skipsStartCheck: true }],
    ["a listener that names no tenant", { claimsTenant: true }],
    ["NAT-free: an answer read", { forgetsActor: true }],
    ["a send that replaces", { keepsReplaced: true }],
    ["onPauseClosed delivered twice", { skipsNoticeDedupe: true }],
    ["onPauseTimeoutChanged delivered twice", { skipsNoticeDedupe: true }],
    ["onPauseExpiring delivered twice", { skipsNoticeDedupe: true }],
    ["onPauseReassigned delivered twice", { skipsNoticeDedupe: true }],
    ["an answer delivered off the pause's card", { skipsBinding: true }],
    [
      "NAT-free: an answer delivered off the pause's card",
      {
        pollsThroughChannel: true,
        skipsBinding: true,
      },
    ],
    ["NAT-free: an answer delivered off the pause's card", { skipsBinding: true }],
    ["onPauseClosed delivered to another pod", { ignoresExternalRef: true }],
    ["onPauseTimeoutChanged delivered to another pod", { ignoresExternalRef: true }],
    ["onPauseExpiring delivered to another pod", { ignoresExternalRef: true }],
    ["onPauseReassigned delivered to another pod", { ignoresExternalRef: true }],
    ["onPauseClosed with no externalRef", { guessesCard: true }],
    ["onPauseTimeoutChanged with no externalRef", { guessesCard: true }],
    ["onPauseExpiring with no externalRef", { guessesCard: true }],
    ["onPauseReassigned with no externalRef", { guessesCard: true }],
  ])("%s fails a transport with %j", async (name, flaws) => {
    expect(await passes(name, {})).toBe(true);
    expect(await passes(name, flaws)).toBe(false);
  });

  it("a transport that finds the pause by its message alone keeps every rule", async () => {
    for (const { name, skipWhen, hook } of CHANNEL_TRANSPORT_CASES)
      if (skipWhen === undefined && hook === undefined)
        expect([name, await passes(name, { looksUpByMessage: true })]).toEqual([name, true]);
  });

  it("a listener that names another channel answers none of this one's pauses", async () => {
    const clock = new VirtualClock(new Date(TEST_START));
    const app = new FakeTransportApp(clock);
    const harness = referenceHarness(app, clock, {}, "another-channel");
    app.refuse(harness.actorOf(TransportUser.Unauthorized).id);
    app.recordExternalRef(harness.externalRef);
    const answer = { pauseId: TRANSPORT_PAUSE, approve: true, user: TransportUser.Authorized };
    await harness.handle(await harness.webhookRequest(answer));
    // its own channel's first, and then whether the pause is of a channel that is gone
    expect(app.lookups.map(({ filter }) => filter.channel)).toEqual(["another-channel", undefined]);
    expect(app.seen).toEqual([]);
  });

  it("a vendor that stamps no time still has its redelivery refused, by its delivery id", async () => {
    const options = { hasWindow: false };
    expect(await passes("a replayed request", { skipsWindow: true }, options)).toBe(true);
    expect(
      await passes("a replayed request", { skipsWindow: true, skipsDeliveryDedupe: true }, options),
    ).toBe(false);
  });

  it.each<[string, Flaws]>([
    ["a request with the shared-secret header missing", { skipsSecret: true }],
    ["a request with the shared-secret header wrong", { skipsSecret: true }],
    ["a request with the shared-secret header missing", { readsBodyFirst: true }],
    ["a request with the shared-secret header wrong", { readsBodyFirst: true }],
  ])("%s fails a transport with %j", async (name, flaws) => {
    const options = { hasWindow: false, secretHeader: SECRET_HEADER };
    expect(await passes(name, { usesSecretHeader: true }, options)).toBe(true);
    expect(await passes(name, { usesSecretHeader: true, ...flaws }, options)).toBe(false);
  });

  it.each<[string, Flaws]>([
    ["an answer the application could not record (the store", { tellsAtOnce: false }],
    ["an answer the application could not record (the store", { tellsPassingFailure: true }],
    ["an answer the application could not record (the store", { swallowsFailure: true }],
    [
      "NAT-free: an answer the application could not record (the store",
      { tellsAtOnce: false, tellsRoundFailureAsRefused: true },
    ],
    [
      "NAT-free: an answer the application could not record (the store",
      { tellsAtOnce: false, tellsRoundFailureAsRefused: true, roundHasOwnWords: true },
    ],
    ["an answer that is never taken (the check", { tellsFirstTextOnly: true }],
    ["an answer that is never taken (the store", { retriesForEver: true }],
    ["NAT-free: an answer that is never taken (the store", { tellsPassingFailure: true }],
    ["an answer that was recorded before the application failed is", { tellsAtOnce: false }],
    [
      "an answer that was recorded before the application failed is",
      { tellsAtOnceAsRefused: true },
    ],
    [
      "an answer that was recorded before the application failed, past",
      { tellsUnconfirmedAsRefused: true },
    ],
  ])(
    "for a vendor that never delivers again, %s fails a transport with %j",
    async (name, flaws) => {
      const options = { neverRedelivers: true } as const;
      expect(await passes(name, { tellsAtOnce: true }, options)).toBe(true);
      expect(await passes(name, { tellsAtOnce: true, ...flaws }, options)).toBe(false);
    },
  );

  it("a round may refuse in words of its own", async () => {
    const name = "NAT-free: an answer the application could not record (the store";
    expect(await passes(name, { roundHasOwnWords: true })).toBe(true);
  });

  it("for a vendor that never delivers again, one honest text for both moments is enough", async () => {
    const flaws = { tellsAtOnce: true, tellsUnconfirmedAsNotKnown: true };
    for (const name of [
      "an answer that is never taken (the store",
      "an answer that was recorded before the application failed, past",
    ])
      expect([name, await passes(name, flaws, { neverRedelivers: true })]).toEqual([name, true]);
  });

  it("where the vendor delivers again, a person told at once fails the contract", async () => {
    const name = "an answer the application could not record (the store";
    expect(await passes(name, { tellsAtOnce: true })).toBe(false);
  });

  it("a transport that wants a header secret is not asked for a signature, and the other way round", () => {
    const tampered = CHANNEL_TRANSPORT_CASES.find((one) => one.name.startsWith("a tampered"));
    const missing = CHANNEL_TRANSPORT_CASES.find((one) => one.name.includes("header missing"));
    const bySignature = {
      name: "a",
      harness: () => referenceHarness(new FakeTransportApp(), new VirtualClock()),
    };
    const byHeader = { ...bySignature, secretHeader: SECRET_HEADER };
    expect(tampered?.skipWhen?.(bySignature)).toBeUndefined();
    expect(tampered?.skipWhen?.(byHeader)).toContain("shared-secret header");
    expect(missing?.skipWhen?.(byHeader)).toBeUndefined();
    expect(missing?.skipWhen?.(bySignature)).toContain("signature");
  });

  it("the fake application gives its pause with the recorded externalRef, by id or message, and none before one is recorded", async () => {
    const app = new FakeTransportApp();
    const here = { channel: TRANSPORT_CHANNEL, allTenants: true } as const;
    const byId = async () =>
      (await findChannelPauses(app, { ...here, pauseId: TRANSPORT_PAUSE })).items[0]?.externalRef;
    const byRef = async (externalRef: string) =>
      (await findChannelPauses(app, { ...here, externalRef })).items.length;
    expect(await byId()).toBeUndefined();
    expect(await byRef("card-9")).toBe(0);
    app.recordExternalRef("card-9");
    expect(await byId()).toBe("card-9");
    expect([await byRef("card-9"), await byRef("card-8")]).toEqual([1, 0]);
    expect((await findChannelPauses(app, here)).items).toHaveLength(1);
    expect((await findChannelPauses(app, { ...here, channel: "any-channel" })).items).toEqual([]);
    await expect(findChannelPauses(app, { channel: TRANSPORT_CHANNEL })).rejects.toMatchObject({
      code: "validation.tenant-required",
    });
    expect(
      (await findChannelPauses(app, { channel: TRANSPORT_CHANNEL, tenantId: "other" })).items,
    ).toEqual([]);
    expect(app.lookups).toHaveLength(10);
  });

  it("the fake application resolves the Clock it was given, a Logger that keeps its entries and a RateLimitRepository, and nothing else", async () => {
    const clock = new VirtualClock(new Date(TEST_START));
    const app = new FakeTransportApp(clock);
    expect(app.resolve(Clock)).toBe(clock);
    expect(new FakeTransportApp().resolve(Clock).now()).toStrictEqual(new Date(TEST_START));
    const logger = app.resolve(Logger);
    expect(app.resolve(Logger)).toBe(logger);
    logger.write({ level: LogLevel.Debug, code: "x.y", message: "m", time: clock.now() });
    expect(app.logged.map((entry) => entry.code)).toStrictEqual(["x.y"]);
    const limits = app.resolve(RateLimitRepository);
    expect(app.resolve(RateLimitRepository)).toBe(limits);
    expect(await limits.acquire("key", 1, seconds(10))).toBeDefined();
    expect(await limits.acquire("key", 1, seconds(10))).toBeUndefined();
    expect(() => app.resolve(Date as never)).toThrow(
      /Clock, Logger and RateLimitRepository, not Date/,
    );
  });

  it("the fake application refuses every answer until the refused person is named (fail closed)", async () => {
    const app = new FakeTransportApp();
    await expect(
      app.enqueueResume(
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
