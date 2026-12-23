/**
 * #1622 AC5: `testWith(App, { simulateChannels })` and `ChannelSimulator.for(Target)` run an application's
 * `@Channel` classes in memory at `$0` — the cards they were sent can be read, answered by button or by
 * free text, reassigned, given another deadline, reminded and expired on the working calendar, and polled —
 * while the pause engine, the calendar, the interpreter and `permitAnswer` are the real ones and no vendor
 * channel is built.
 */
import { beforeEach, describe, expect } from "vitest";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import { componentOf } from "../../src/components/metadata.js";
import { PauseStatus } from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import type { ExecutionOutput } from "../../src/app/types.js";
import { ChannelSimulator, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { days, minutes, seconds, workHours } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  DeskExternalTask,
  DeskOrderStart,
  DeskVendorApplication,
  DeskVendorChannel,
  EscalatedExternalTask,
  EscalatedVendorChannel,
  vendor,
} from "../flow/fixtures/channel-simulator.fixture.js";

/** Friday 16:30 in Tel Aviv: the desk's week is Sunday to Thursday, so two working hours end Sunday 11:00 (09:00Z). */
const FRIDAY = "2026-01-09T14:30:00.000Z";
const REMINDER = "2026-01-11T08:00:00.000Z";
const DEADLINE = "2026-01-11T09:00:00.000Z";
const lead = { actor: { id: "lead" } };
const operator = { actor: { id: "operator-1" } };

beforeEach(() => {
  vendor.channelsBuilt = 0;
  vendor.sent = 0;
});

const simulated = testWith(DeskVendorApplication, { simulateChannels: true, startAt: FRIDAY });
const listed = testWith(DeskVendorApplication, {
  simulateChannels: [DeskExternalTask],
  startAt: FRIDAY,
});
const standalone = testWith(DeskVendorApplication, {
  services: [ChannelSimulator.for(DeskExternalTask, { ttl: days(1) })],
  startAt: FRIDAY,
});
const plain = testWith(DeskVendorApplication, { startAt: FRIDAY });

const open = (app: TestApp, orderId = "o-1"): Promise<ExecutionOutput> =>
  execute(app, DeskOrderStart, { orderId }, { threadId: `thread-${orderId}` });

describe("AC5: simulates cards, replies, calendar reminders, reassignments", () => {
  simulated(
    "AC5: a paused approval is a card at $0: its pause, input, deadline in working time and reference, no vendor channel built",
    async ({ app, channelSimulator }) => {
      const paused = await open(app);

      const card = channelSimulator.openCardFor(DeskExternalTask);

      expect(card).toMatchObject({
        cardId: "card-1",
        externalRef: "sim:desk-vendor-channel:card-1",
        channel: "desk-vendor-channel",
        target: "desk-external-task",
        input: { orderId: "o-1" },
        open: true,
        buttonsEnabled: true,
        notices: [],
      });
      expect(card.expiresAt).toEqual(new Date(DEADLINE));
      const listing = await app.listPauses({ includePauseIds: true });
      expect(listing.items.map((item) => item.pauseId)).toEqual([card.pauseId]);
      expect(paused.pending).toHaveLength(1);
      expect(card.trail.map((entry) => entry.action)).toEqual(["opened"]);
      expect(channelSimulator.cards).toHaveLength(1);
      expect(channelSimulator.openCards).toHaveLength(1);
      expect(vendor).toEqual({ channelsBuilt: 0, sent: 0 });
      // the framework kept the card's reference on the pause
      const page = await app.listPauses({ externalRef: card.externalRef });
      expect(page.items.map((item) => item.pauseKey)).toHaveLength(1);
    },
  );

  simulated(
    "#1690: a card of another tenant is answered as that tenant's pause, found through one allTenants listing",
    async ({ app, channelSimulator }) => {
      await execute(
        app,
        DeskOrderStart,
        { orderId: "o-9" },
        { threadId: "thread-o-9", tenant: { tenantId: "tenant-b" } },
      );
      const card = channelSimulator.openCardFor(DeskExternalTask);
      const listed = await app.listPauses({ allTenants: true, pauseId: card.pauseId });

      expect(listed.items.map((item) => item.tenantId)).toEqual(["tenant-b"]);
      const done = await channelSimulator.decide(card, { approved: true }, lead);

      expect(done.output).toEqual({ status: "o-9: approved" });
      expect(channelSimulator.cards[0]).toMatchObject({ open: false, status: "answered" });
    },
  );

  simulated(
    "AC5: the simulated channel keeps the real @Channel's metadata and none of its deps",
    async ({ app }) => {
      await app.ready();
      const handler = app.resolve(DeskVendorChannel);

      expect(handler).not.toBeInstanceOf(DeskVendorChannel);
      expect(componentOf(handler.constructor)?.meta).toMatchObject({
        name: "desk-vendor-channel",
        target: DeskExternalTask,
        ttl: days(2),
        timeout: seconds(20),
        pollInterval: minutes(2),
        deps: [],
      });
      expect(vendor.channelsBuilt).toBe(0);
    },
  );

  simulated(
    "AC5: a snapshot never moves under a test, a later read shows what happened",
    async ({ app, channelSimulator }) => {
      await open(app);
      const before = channelSimulator.openCardFor(DeskExternalTask);

      await channelSimulator.decide(before, { approved: true }, lead);

      expect(before.open).toBe(true);
      expect(channelSimulator.cards[0]).toMatchObject({
        open: false,
        buttonsEnabled: false,
        status: "answered",
      });
    },
  );

  simulated(
    "AC5: a button decision resumes the pause with the actor and finishes the workflow",
    async ({ app, channelSimulator }) => {
      await open(app);

      const done = await channelSimulator.decide(DeskExternalTask, { approved: true }, lead);

      expect(done.output).toEqual({ status: "o-1: approved" });
      const card = channelSimulator.cards[0];
      expect(card).toMatchObject({ open: false, status: "answered" });
      expect(card?.notices.map((notice) => notice.kind)).toEqual(["closed"]);
    },
  );

  simulated(
    "AC5: a free-text reply goes through the target's real @ChannelInterpreter; one it cannot read leaves the card open",
    async ({ app, channelSimulator }) => {
      await open(app);

      await expect(
        channelSimulator.reply(DeskExternalTask, "perhaps", lead),
      ).rejects.toBeInstanceOf(PauseError.UninterpretableReply);
      expect(channelSimulator.openCardFor(DeskExternalTask).open).toBe(true);

      const done = await channelSimulator.reply(DeskExternalTask, "no, not this one", lead);

      expect(done.output).toEqual({ status: "o-1: refused" });
      expect(channelSimulator.cards[0]?.status).toBe("answered");
    },
  );

  simulated(
    "AC5: an actor the target's permitAnswer refuses changes nothing: the card stays open",
    async ({ app, channelSimulator }) => {
      await open(app);
      const intruder = { actor: { id: "intruder" } };

      await expect(
        channelSimulator.decide(DeskExternalTask, { approved: true }, intruder),
      ).rejects.toBeInstanceOf(PauseError.PermissionDenied);
      await expect(
        channelSimulator.reply(DeskExternalTask, "yes", intruder),
      ).rejects.toBeInstanceOf(PauseError.PermissionDenied);

      expect(channelSimulator.openCardFor(DeskExternalTask)).toMatchObject({
        open: true,
        buttonsEnabled: true,
      });
      const done = await channelSimulator.decide(DeskExternalTask, { approved: true }, lead);
      expect(done.output).toEqual({ status: "o-1: approved" });
    },
  );

  simulated(
    "AC5: advanceToReminder moves the VirtualClock to the working-time reminder (Sunday, not the weekend) and the channel hears onPauseExpiring once",
    async ({ app, clock, channelSimulator }) => {
      await open(app);

      const card = await channelSimulator.advanceToReminder(DeskExternalTask);

      expect(clock.now().getTime()).toBeGreaterThanOrEqual(new Date(REMINDER).getTime());
      expect(clock.now().getTime()).toBeLessThan(new Date(DEADLINE).getTime());
      expect(card.notices.map((notice) => notice.kind)).toEqual(["expiring"]);
      expect(card.notices[0]?.event).toMatchObject({ expiresAt: new Date(DEADLINE) });
      expect(card.open).toBe(true);
      // the reminder is told once: asking for it again is a mistake, not a second delivery
      await expect(channelSimulator.advanceToReminder(DeskExternalTask)).rejects.toMatchObject({
        code: "test.simulated-no-deadline",
      });
    },
  );

  simulated(
    "AC5: advancePastDeadline expires the pause: the card is closed as expired, its buttons off, the channel told",
    async ({ app, channelSimulator }) => {
      await open(app);
      const reminded = await channelSimulator.advanceToReminder(DeskExternalTask);

      const card = await channelSimulator.advancePastDeadline(reminded);

      expect(card).toMatchObject({ open: false, buttonsEnabled: false, status: "expired" });
      expect(card.notices.map((notice) => notice.kind)).toEqual(["expiring", "closed"]);
      const [expired] = channelSimulator.cardsFor(DeskExternalTask);
      if (expired === undefined) throw new Error("the card is gone");
      await expect(
        channelSimulator.decide(expired, { approved: true }, lead),
      ).rejects.toMatchObject({
        code: "test.simulated-card-closed",
      });
    },
  );

  simulated(
    "AC5: setTimeout changes the deadline by working time and the card hears it; null takes the deadline away",
    async ({ app, channelSimulator }) => {
      await open(app);

      const shorter = await channelSimulator.setTimeout(DeskExternalTask, workHours(1), operator);

      expect(shorter.expiresAt).toEqual(new Date(REMINDER));
      expect(shorter.notices.map((notice) => notice.kind)).toEqual(["timeoutChanged"]);
      const none = await channelSimulator.setTimeout(DeskExternalTask, null, operator);
      expect(none.expiresAt).toBeUndefined();
      await expect(channelSimulator.advancePastDeadline(DeskExternalTask)).rejects.toMatchObject({
        code: "test.simulated-no-deadline",
      });
    },
  );

  simulated(
    "AC5: reassign in place changes the card's assignees and keeps it open",
    async ({ app, channelSimulator }) => {
      await open(app);

      const card = await channelSimulator.reassign(DeskExternalTask, {
        assignees: ["lead"],
        ...operator,
      });

      expect(card).toMatchObject({
        cardId: "card-1",
        assignees: ["lead"],
        open: true,
        buttonsEnabled: true,
      });
      expect(card.notices.map((notice) => notice.kind)).toEqual(["reassigned"]);
      expect(channelSimulator.cards).toHaveLength(1);
    },
  );

  simulated(
    "AC5: reassign to another target's channel posts a new card that replaces the old: its buttons are off and clicking it throws",
    async ({ app, channelSimulator }) => {
      await open(app);
      const old = channelSimulator.openCardFor(DeskExternalTask);

      const fresh = await channelSimulator.reassign(old, {
        target: EscalatedExternalTask,
        channel: EscalatedVendorChannel,
        assignees: ["lead"],
        ...operator,
      });

      expect(fresh).toMatchObject({
        cardId: "card-2",
        channel: "escalated-vendor-channel",
        target: "escalated-external-task",
        replacesPauseId: old.pauseId,
        open: true,
        buttonsEnabled: true,
        assignees: ["lead"],
      });
      const oldNow = channelSimulator.cardsFor(DeskExternalTask)[0];
      expect(oldNow).toMatchObject({ open: false, buttonsEnabled: false });
      expect(channelSimulator.openCards.map((card) => card.cardId)).toEqual(["card-2"]);
      await expect(channelSimulator.decide(old, { approved: true }, lead)).rejects.toMatchObject({
        code: "test.simulated-card-closed",
        message: expect.stringContaining("[test.simulated-card-closed]"),
      });
      // a target only escalated to is in no workflow of the application, so it has no generated types
      const approved = { approved: true } as never;
      const done = await channelSimulator.decide(EscalatedExternalTask, approved, lead);
      expect(done.output).toEqual({ status: "o-1: approved" });
      expect(vendor).toEqual({ channelsBuilt: 0, sent: 0 });
    },
  );

  simulated(
    "AC5: enqueuePoll feeds the runtime's poll of the channel: a decision with an actor answers the pause, a reply goes through the interpreter",
    async ({ app, clock, channelSimulator }) => {
      await open(app);
      channelSimulator.enqueuePoll(DeskExternalTask, ChannelOutcome.replied("yes", lead));

      await clock.advance(minutes(3));

      expect(channelSimulator.cards[0]).toMatchObject({ open: false, status: "answered" });
      await open(app, "o-2");
      channelSimulator.enqueuePoll(
        DeskExternalTask,
        ChannelOutcome.decided({ approved: false }, lead),
      );
      await clock.advance(minutes(3));
      expect(channelSimulator.cards[1]).toMatchObject({ open: false, status: "answered" });
      expect(vendor.sent).toBe(0);
    },
  );

  simulated(
    "AC5: a poll with nothing queued waits on: the card stays open",
    async ({ app, clock, channelSimulator }) => {
      await open(app);

      await clock.advance(minutes(5));

      expect(channelSimulator.openCardFor(DeskExternalTask).open).toBe(true);
    },
  );

  simulated(
    "AC5: a notice told again with its deliveryId is kept once on the card",
    async ({ app, channelSimulator }) => {
      await open(app);
      const card = await channelSimulator.advanceToReminder(DeskExternalTask);
      const handler = app.resolve(DeskVendorChannel);
      const tell = (): Promise<unknown> =>
        Reflect.apply(Reflect.get(handler, "onPauseExpiring"), handler, [card.notices[0]?.event]);

      await tell();
      await tell();

      expect(channelSimulator.cards[0]?.notices).toHaveLength(1);
    },
  );

  simulated(
    "AC5: the pause is a real one: the repository holds it pending until the card is answered",
    async ({ app, channelSimulator }) => {
      await open(app);
      const card = channelSimulator.openCardFor(DeskExternalTask);
      const record = async () =>
        app.resolve(PausedExecutionRepository).findByTenantIdAndPauseId("default", card.pauseId);

      expect((await record())?.status).toBe(PauseStatus.Pending);
      await channelSimulator.decide(card, { approved: true }, lead);
      expect((await record())?.status).not.toBe(PauseStatus.Pending);
    },
  );
});

describe("AC5: what is simulated is chosen", () => {
  plain(
    "AC5: without simulateChannels the application's own channel runs and the simulator says it is off",
    async ({ app, channelSimulator }) => {
      await open(app);

      expect(vendor.channelsBuilt).toBeGreaterThan(0);
      expect(vendor.sent).toBe(1);
      expect(channelSimulator.cards).toEqual([]);
      expect(() => channelSimulator.openCardFor(DeskExternalTask)).toThrow(
        expect.objectContaining({ code: "test.channel-simulator-not-enabled" }),
      );
      expect(() => channelSimulator.cardsFor(DeskExternalTask)).toThrow(/simulateChannels: true/u);
    },
  );

  listed(
    "AC5: simulateChannels with a list simulates only the channels (or targets) in it — an escalatesTo target left out keeps its own channel",
    async ({ app, channelSimulator }) => {
      await open(app);

      expect(channelSimulator.openCardFor(DeskExternalTask).channel).toBe("desk-vendor-channel");
      expect(app.resolve(DeskVendorChannel)).not.toBeInstanceOf(DeskVendorChannel);
      // the other channel is the application's own: built with the target it is escalated to
      expect(app.resolve(EscalatedVendorChannel)).toBeInstanceOf(EscalatedVendorChannel);
      expect(vendor.channelsBuilt).toBe(1);
      expect(vendor.sent).toBe(0);
    },
  );

  standalone(
    "AC5: ChannelSimulator.for(Target) in services simulates that target alone, with the options it was given",
    async ({ app, channelSimulator }) => {
      await open(app);

      expect(ChannelSimulator.isSimulated(ChannelSimulator.for(DeskExternalTask))).toBe(true);
      expect(channelSimulator.openCardFor(DeskExternalTask)).toMatchObject({
        open: true,
        input: { orderId: "o-1" },
      });
      expect(componentOf(app.resolve(DeskExternalTask).constructor)?.meta).toMatchObject({
        name: "simulated-channel-for-desk-external-task",
        ttl: days(1),
      });
      // the application's own channel of that target is never built; the escalation target's is (it is not simulated)
      expect(vendor).toEqual({ channelsBuilt: 1, sent: 0 });
    },
  );

  simulated(
    "AC5: a card of a target nobody asked about is no open pause",
    async ({ app, channelSimulator }) => {
      await open(app);

      expect(() => channelSimulator.openCardFor(EscalatedExternalTask)).toThrow(
        expect.objectContaining({ code: "test.no-open-pause" }),
      );
    },
  );
});
