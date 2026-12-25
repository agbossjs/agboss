/**
 * #1615 AC2: a pause, a cancel, the retention and a calendar meet a fire that is under way, on both core stores. One
 * slot starts one execution, and an operator's pause is never undone.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import {
  ScheduleCalendarPolicy,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "../../src/schedules/schedule-policies.js";
import type { ScheduleMeta } from "../../src/schedules/schedule.decorator.js";
import { days, minutes, seconds } from "../../src/units/index.js";
import { KEY, settled, V1 } from "./support/firing-world-instance.js";
import { STORE_KINDS, type StoreKind } from "./support/firing-world-stores.js";
import { FiringWorld } from "./support/firing-world.js";

const slot = (time: string): number => Date.parse(`2026-01-05T${time}:00.000Z`);
const CLAIM_OVER = seconds(31);

async function dueWorld(kind: StoreKind, meta: Partial<ScheduleMeta> = {}) {
  const world = new FiringWorld(kind);
  const first = world.instance({ build: V1, meta }, "a");
  const second = world.instance({ build: V1, meta }, "b");
  await first.declares();
  await world.clock.advance(minutes(4.5));
  return { world, first, second, store: world.stores.schedules };
}

describe.each(STORE_KINDS)("#1615: an operator meets a fire (%s)", (kind) => {
  it("13: a pause before the reservation — the evaluation writes nothing and starts nothing", async () => {
    const { world, first, store } = await dueWorld(kind);
    const wakes = first.holds("before reserveFire");
    await first.looks();
    await store.pause(KEY);
    wakes();
    await settled();

    await world.worksOff();
    expect(world.started).toEqual([]);
    expect(await world.row()).toMatchObject({
      isPaused: true,
      nextFireAt: new Date(slot("09:05")),
    });
  });

  it("13, R6: a pause after the enqueue — the run goes on, is written down, and the pause stands", async () => {
    const { world, first, second, store } = await dueWorld(kind);
    first.holds("after enqueue");
    await first.looks();
    await store.pause(KEY, "a look at the bill");
    await second.looks();

    const row = await world.row();
    expect([row.reserved, row.isPaused, row.activeExecutionId]).toEqual([undefined, true, "e-1"]);
    await world.worksOff();
    expect(world.started).toHaveLength(1);
  });

  it.each([
    [false, [], { paused: 1 }],
    [true, ["e-1"], {}],
  ])(
    "R6: a pause before the enqueue holds the slot, a resume with catch-up %s decides on it",
    async (catchesUp, starts, skipped) => {
      const { world, first, second, store } = await dueWorld(kind, { every: minutes(60) });
      await world.clock.advance(minutes(55));
      first.holds("before enqueue");
      await first.looks();
      await store.pause(KEY);
      await second.looks();
      expect((await world.row()).reserved?.isHeld).toBe(true);
      await world.clock.advance(minutes(5));
      expect(await second.looks()).toBe(false);

      await store.resume(KEY, { catchesUp });
      await second.looks();
      await world.worksOff();
      expect(world.started.map(({ executionId }) => executionId)).toEqual(starts);
      expect(world.skipped()).toEqual(skipped);
    },
  );

  it.each(["after enqueue", "before enqueue"] as const)(
    "R8: dead or stalled %s, a long pause, the run over and swept — the resume starts it no second time",
    async (moment) => {
      const { world, first, second, store } = await dueWorld(kind, {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
      });
      const wakes = first.holds(moment);
      await first.looks();
      await store.pause(KEY);
      if (moment === "before enqueue") {
        await second.looks();
        wakes();
        await settled();
      }
      await world.worksOff();
      expect(world.started).toHaveLength(1);

      await world.clock.advance(days(60));
      await world.sweeps();
      await store.resume(KEY, { catchesUp: false });
      await second.looks();
      await second.looks();
      await world.worksOff();
      expect(world.started).toHaveLength(1);
      await world.sweeps();
      expect(await world.stores.queue.findByTenantIdAndExecutionId("default", "e-1")).toBe(
        undefined,
      );
    },
  );

  it("Q3: the queued run is cancelled by its user before the commit — the slot was started, and is not again", async () => {
    const { world, first, second } = await dueWorld(kind);
    first.holds("after enqueue");
    await first.looks();
    await world.stores.queue.withdrawQueuedByExecutionId("default", "e-1");
    await world.clock.advance(CLAIM_OVER);
    await second.looks();
    await world.worksOff();

    expect(world.started).toEqual([]);
    expect(await world.row()).toMatchObject({ lastSlotAt: new Date(slot("09:05")) });
    expect(world.reports[0]?.fired?.executionId).toBe("e-1");
  });

  it("16: an execution that is live when it is asked about blocks the slot, which is kept or dropped, never run beside it", async () => {
    for (const [overlapPolicy, later, skipped] of [
      [ScheduleOverlapPolicy.Skip, 1, { overlap: 1 }],
      [ScheduleOverlapPolicy.BufferOne, 2, {}],
    ] as const) {
      const { world, first } = await dueWorld(kind, { overlapPolicy });
      await first.looks();
      const run = await world.works();
      await world.clock.advance(minutes(5));
      await first.looks();
      expect([world.started.length, world.skipped()]).toEqual([1, skipped]);
      if (run !== undefined) await world.ends(run);
      await first.looks();
      await world.worksOff();
      expect(world.started).toHaveLength(later);
    }
  });

  it.each([ScheduleOverlapPolicy.Skip, ScheduleOverlapPolicy.BufferOne])(
    "#1890: a run that rested once and is over blocks no slot, though its record went before its row (%s)",
    async (overlapPolicy) => {
      const { world, first } = await dueWorld(kind, { overlapPolicy });
      await first.looks();
      const run = await world.works();
      if (run === undefined) throw new Error("the first slot began");
      // its worker let it go at a pause; the row says no more, whatever became of the run
      await world.ends(run, ExecutionRecordStatus.Paused);
      await world.clock.advance(minutes(5));
      await first.looks();
      await world.worksOff();
      expect([world.started.length, world.skipped()]).toEqual([2, {}]);
    },
  );

  it.each([
    [ScheduleOverlapPolicy.Skip, 1, { overlap: 1 }],
    [ScheduleOverlapPolicy.BufferOne, 2, {}],
  ] as const)(
    "#1890: a root that is paused before it began is live though it has no record: its slot is held (%s)",
    async (overlapPolicy, later, skipped) => {
      const { world, first } = await dueWorld(kind, { overlapPolicy });
      await first.looks();
      const { queue } = world.stores;
      expect(await queue.parkByTenantIdAndExecutionId("default", "e-1")).toBe(true);
      await world.clock.advance(minutes(5));
      await first.looks();
      await world.worksOff();
      // nothing ran beside the paused one: the next slot is dropped, or kept for later
      expect([world.started.length, world.skipped()]).toEqual([0, skipped]);

      await queue.unparkByTenantIdAndExecutionId("default", "e-1");
      await world.worksOff();
      await first.looks();
      await world.worksOff();
      expect(world.started).toHaveLength(later);
    },
  );

  it("A2: a slot its calendar deferred is reserved, crashes and is finished as the slot it is", async () => {
    const opens = Date.parse("2026-01-05T09:20:00.000Z");
    const calendar = {
      addWorkingTime: ({ from }: { readonly from: Date }) =>
        Promise.resolve(new Date(Math.max(from.getTime(), opens) + 1)),
    };
    const { world, first, second } = await dueWorld(kind, {
      ...{ calendar: calendar as never, every: minutes(15) },
      whenNonWorking: ScheduleCalendarPolicy.NextWorkingInstant,
    });
    await world.clock.advance(minutes(11));
    await first.looks();
    expect(world.started).toEqual([]);
    await world.clock.advance(minutes(4.5));
    first.holds("before enqueue");
    await first.looks();
    await world.clock.advance(CLAIM_OVER);
    await second.looks();
    await world.worksOff();
    expect(world.started).toMatchObject([{ executionId: "e-1", slotAt: slot("09:15") }]);
  });
});
