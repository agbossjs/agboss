/**
 * #1615 AC4: a slot that was reserved and never queued, and a run an operator started by hand meanwhile. Under `Skip` and
 * `BufferOne` the slot does not start beside that run: it is skipped, or waits for its end, and starts once. In memory and on SQLite.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ScheduleOverlapPolicy } from "../../src/index.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import type { TestApp } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import {
  ended,
  pass,
  ranSlots,
  resetRuns,
  runs,
  scheduledApplication,
  scheduleWith,
} from "./fixtures/firing.application.js";
import { onItsOwn } from "./support/on-its-own.js";

beforeEach(() => {
  resetRuns();
  resetLogged();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const NAME = "five-schedule";
const TWO = {
  storage: "listed" as const,
  instances: [{ role: ExecutionRole.Worker }, { role: ExecutionRole.Worker }],
};
const slot = (time: string): string => `2026-01-05T${time}:00.000Z`;

const rowIn = async (app: TestApp) =>
  definedOf(
    (await app.resolve(ScheduleRepository).list("scheduled-application"))[0],
    "the schedule is declared",
  );

/** Holds the calls that queue the first slot's root, a call and its second try, until `release`; every other root is queued. */
function frozenSlot(app: TestApp) {
  const queue = app.resolve(RootExecutionQueueRepository);
  const real = queue.enqueue.bind(queue);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const frozen = { id: "", answers: [] as Promise<unknown>[] };
  vi.spyOn(queue, "enqueue").mockImplementation((root) => {
    if (frozen.id === "") frozen.id = root.executionId;
    if (root.executionId !== frozen.id || frozen.answers.length >= 2) return real(root);
    const answer = gate.then(() => real(root));
    frozen.answers.push(answer);
    return answer;
  });
  const lets = async (): Promise<void> => {
    release();
    await Promise.allSettled(frozen.answers);
  };
  return { frozen, lets };
}

/** The first instance has reserved the slot of 09:30 and stands before the queue. */
async function reserved(apps: readonly TestApp[], clock: VirtualClock) {
  const first = definedOf(apps[0], "the test runs two instances");
  const second = definedOf(apps[1], "the test runs two instances");
  await first.ready();
  const { frozen, lets } = frozenSlot(first);
  await pass(clock, minutes(30) + seconds(5));
  expect((await rowIn(first)).reserved?.executionId).toBe(frozen.id);
  return { first, second, frozen, lets };
}

const began = (): readonly string[] => runs.began.map(({ executionId }) => executionId);

const skippedFor = (reason: string): number =>
  logged
    .filter(({ code }) => code === "schedule.slots-skipped")
    .reduce((sum, { attributes }) => sum + Number(attributes?.[reason] ?? 0), 0);

/** The next give-up of a reservation, whichever instance writes it, is written, and the instance dies with the answer. */
function diesGivingUp(app: TestApp) {
  const died = { isOver: false };
  // on the class: the other instance is built later, and the first of them to give the slot up is the one that dies
  const stores = Object.getPrototypeOf(app.resolve(ScheduleRepository)) as ScheduleRepository;
  const real = Reflect.get<typeof stores, "giveUpReservation">(stores, "giveUpReservation");
  vi.spyOn(stores, "giveUpReservation").mockImplementation(async function (
    this: ScheduleRepository,
    claim,
  ) {
    const outcome = await real.call(this, claim);
    if (died.isOver || outcome !== "given-up") return outcome;
    died.isOver = true;
    throw new Error("the instance died here");
  });
  return died;
}

const givenUpFor = (time: string): number =>
  logged.filter(
    ({ code, message }) =>
      code === "schedule.reservation-given-up" &&
      message.startsWith(`${NAME}: its slot ${slot(time)}`),
  ).length;

for (const on of ["memory", "sqlite"] as const)
  describe(`#1615 AC4: a reserved slot and a run started by hand (${on})`, () => {
    const withPolicy = (overlapPolicy: ScheduleOverlapPolicy) =>
      onItsOwn(
        () =>
          scheduledApplication(
            on,
            [scheduleWith({ every: minutes(30), misfireGrace: minutes(15), overlapPolicy })],
            [RecordingLogger],
          ),
        TWO,
      );
    const skipping = withPolicy(ScheduleOverlapPolicy.Skip);
    const buffering = withPolicy(ScheduleOverlapPolicy.BufferOne);

    skipping(
      "Skip: the instance that reserved it is gone, and the run is going: the slot is skipped, and the next one fires",
      async ({ apps, clock }) => {
        const { first, second, frozen, lets } = await reserved(apps, clock);
        runs.worksFor = minutes(20);

        const run = await first.triggerScheduleNow(NAME);
        await second.ready();
        await pass(clock, minutes(3));

        expect(began()).toEqual([run.executionId]);
        expect(skippedFor("overlap")).toBe(1);
        expect((await rowIn(second)).activeExecutionId).toBe(run.executionId);
        await lets();
        await pass(clock, minutes(28));
        expect(began()).not.toContain(frozen.id);
        expect(ranSlots().slice(1)).toEqual([slot("10:00")]);
        await ended(clock);
      },
    );

    skipping(
      "Skip: a pause held it, and is lifted with a catch-up while the run is going: the slot is skipped",
      async ({ apps, clock }) => {
        const { first, second } = await reserved(apps, clock);
        await first.pauseSchedule(NAME);
        await second.ready();
        await pass(clock, minutes(2));
        expect((await rowIn(first)).reserved?.isHeld).toBe(true);
        runs.worksFor = minutes(20);

        const run = await second.triggerScheduleNow(NAME);
        await second.resumeSchedule(NAME, { catchUp: true });
        await pass(clock, minutes(3));

        expect(began()).toEqual([run.executionId]);
        expect(skippedFor("overlap")).toBe(1);
        await ended(clock);
      },
    );

    buffering(
      "BufferOne: the slot waits for the run and starts once, whatever the instance that stalled still queues",
      async ({ apps, clock }) => {
        const { first, second, frozen, lets } = await reserved(apps, clock);
        runs.worksFor = minutes(20);

        const run = await first.triggerScheduleNow(NAME);
        await second.ready();
        await pass(clock, seconds(15));
        expect((await rowIn(second)).bufferedSlotAt?.toISOString()).toBe(slot("09:30"));
        // in time still by the claim it was reserved under: its row holds the slot, and its tree is cancelled
        await lets();
        await pass(clock, minutes(3));
        expect(began()).toEqual([run.executionId]);

        await pass(clock, minutes(18));
        expect(ranSlots().slice(1)).toEqual([slot("09:30")]);
        expect(began()).not.toContain(frozen.id);
        expect(skippedFor("overlap")).toBe(0);
        await ended(clock);
      },
    );

    buffering(
      "BufferOne: a slot that came after a pause without a catch-up is kept too",
      async ({ apps, clock }) => {
        const first = definedOf(apps[0], "the test runs two instances");
        await first.ready();
        await pass(clock, minutes(5));
        await first.pauseSchedule(NAME);
        await first.resumeSchedule(NAME);
        const { frozen } = frozenSlot(first);
        await pass(clock, minutes(25) + seconds(5));
        expect((await rowIn(first)).reserved?.executionId).toBe(frozen.id);
        runs.worksFor = minutes(20);

        const run = await first.triggerScheduleNow(NAME);
        await definedOf(apps[1], "the test runs two instances").ready();
        await pass(clock, minutes(3));
        expect(began()).toEqual([run.executionId]);
        await pass(clock, minutes(19));

        expect(ranSlots().slice(1)).toEqual([slot("09:30")]);
        expect(skippedFor("paused")).toBe(0);
        await ended(clock);
      },
    );

    buffering(
      "BufferOne: another root ran the slot, and the instance that saw it died giving up its own: the slot does not run again",
      async ({ apps, clock }) => {
        const first = definedOf(apps[0], "the test runs two instances");
        const second = definedOf(apps[1], "the test runs two instances");
        await first.ready();
        const queue = first.resolve(RootExecutionQueueRepository);
        const real = queue.enqueue.bind(queue);
        vi.spyOn(queue, "enqueue").mockImplementationOnce(async (root) => {
          await real({ ...root, executionId: "holder", threadId: "of-the-holder" });
          // SQLite wakes no claimer of the process that queued it: whoever queues a root does
          remoteChildSignals.rootQueued();
          return real(root);
        });
        const died = diesGivingUp(first);
        await pass(clock, minutes(30) + seconds(5));
        expect(died.isOver).toBe(true);
        expect(began()).toEqual(["holder"]);
        runs.worksFor = minutes(20);

        const run = await first.triggerScheduleNow(NAME);
        await second.ready();
        await pass(clock, minutes(24));

        expect(began()).toEqual(["holder", run.executionId]);
        expect(skippedFor("dropped")).toBe(1);
        expect(givenUpFor("09:30")).toBe(1);
        expect((await rowIn(second)).bufferedSlotAt).toBeUndefined();
        await ended(clock);
      },
    );

    for (const isLive of [true, false])
      buffering(
        `BufferOne: the instance that was to keep the slot died before it wrote that, the run is ${isLive ? "going" : "over"} at the next look: the slot is told as dropped once, and the next one fires`,
        async ({ apps, clock }) => {
          const { first, second, frozen } = await reserved(apps, clock);
          const died = diesGivingUp(first);
          runs.worksFor = minutes(20);
          const run = await first.triggerScheduleNow(NAME);
          await second.ready();
          for (let waited = 0; waited < 60 && !died.isOver; waited += 1)
            await pass(clock, seconds(1));
          expect(died.isOver).toBe(true);
          expect((await rowIn(first)).reserved?.isGivenUp).toBe(true);
          if (!isLive) await first.cancel(run.threadId);

          await pass(clock, minutes(25));
          expect(began()).toEqual([run.executionId]);
          expect(skippedFor("dropped")).toBe(1);
          expect(givenUpFor("09:30")).toBe(1);
          await pass(clock, minutes(6));

          expect(ranSlots().slice(1)).toEqual([slot("10:00")]);
          expect(began()).not.toContain(frozen.id);
          await ended(clock);
        },
      );
  });
