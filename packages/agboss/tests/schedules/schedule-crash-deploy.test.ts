/**
 * #1615 AC1, AC2: a deployment, a move to another tenant or a rollback meets a fire that is under way, on both core stores. Every slot
 * that had come starts one execution or is told, and what was reserved is settled whatever became of the schedule.
 */
import { describe, expect, it } from "vitest";
import {
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "../../src/schedules/schedule-policies.js";
import { countOfRest } from "../../src/schedules/slot-rest.js";
import type { ScheduleMeta } from "../../src/schedules/schedule.decorator.js";
import { days, minutes, seconds } from "../../src/units/index.js";
import { APPLICATION, settled, V1, V2 } from "./support/firing-world-instance.js";
import { STORE_KINDS, type StoreKind } from "./support/firing-world-stores.js";
import { FiringWorld } from "./support/firing-world.js";

const slot = (time: string): number => Date.parse(`2026-01-05T${time}:00.000Z`);
const FORMER = { tenantId: "former" };
const CLAIM_OVER = seconds(31);

/** An instance of the old build whose slot of 09:05 is due, and one of the new build; `none`: it lists no schedule. */
async function deployment(
  kind: StoreKind,
  old: Partial<ScheduleMeta>,
  next: Partial<ScheduleMeta> | "none",
) {
  const world = new FiringWorld(kind);
  const former = world.instance({ build: V1, meta: old }, "old");
  const latter = world.instance({ build: V2, meta: next === "none" ? undefined : next }, "new");
  await former.declares();
  await world.clock.advance(minutes(4.5));
  return { world, former, latter };
}

const STOPS: readonly (readonly [string, Partial<ScheduleMeta> | "none"])[] = [
  ["drops the schedule", "none"],
  ["disables it", { enabled: false }],
  ["moves it to another tenant", { tenant: { tenantId: "latter" } }],
];

describe.each(STORE_KINDS)("#1665: the new build comes back as a canary (%s)", (kind) => {
  /** The new build reserved the slot of 09:05 and died before it queued the root; the old one runs the schedules again. */
  async function takenBack(meta: Partial<ScheduleMeta> | undefined) {
    const world = new FiringWorld(kind);
    const stable = world.instance({ build: V1, meta }, "stable");
    const next = world.instance({ build: V2, meta: {} }, "next");
    await stable.declares();
    await next.declares();
    await world.clock.advance(minutes(4.5));
    next.holds("before enqueue");
    await next.looks();
    const reserved = (await world.row()).reserved?.executionId;
    await stable.declares([V2]);
    await world.clock.advance(CLAIM_OVER);
    await stable.looks();
    await world.worksOff();
    return { world, reserved };
  }

  it("the stable build finishes the slot it had reserved, once and under the same id", async () => {
    const { world, reserved } = await takenBack({});

    expect(reserved).toBe("e-1");
    expect(world.started).toMatchObject([{ executionId: "e-1" }]);
    expect(world.skipped()).toEqual({});
  });

  it("a stable build that does not know the schedule starts nothing and tells the slot", async () => {
    const { world } = await takenBack(undefined);

    expect(world.started).toEqual([]);
    expect(world.skipped()).toEqual({ dropped: 1 });
  });
});

describe.each(STORE_KINDS)("#1615: a deployment meets a fire (%s)", (kind) => {
  it.each(STOPS)(
    "R2: it %s after the enqueue — the run is written down, for the tenant it was started for",
    async (_name, next) => {
      const { world, former, latter } = await deployment(kind, { tenant: FORMER }, next);
      former.holds("after enqueue");
      await former.looks();

      await latter.declares();
      await world.clock.advance(CLAIM_OVER);
      expect(await latter.looks()).toBe(true);

      expect((await world.row()).reserved).toBeUndefined();
      await world.worksOff();
      expect(world.started).toMatchObject([{ executionId: "e-1", tenantId: "former" }]);
      expect(world.skipped()).toEqual({});
    },
  );

  it.each([
    ["another cadence that has the slot", { every: minutes(10) }, 1],
    ["another cadence that has it not", { every: minutes(7) }, 0],
    ["no schedule", "none", 0],
    ["the schedule disabled", { enabled: false }, 0],
  ] as const)(
    "the slots an outage missed are told when the instance that reserved the latest dies: the next build has %s",
    async (_name, next, started) => {
      const { world, former, latter } = await deployment(kind, {}, next);
      await world.clock.advance(minutes(25));
      former.holds("before enqueue");
      await former.looks();
      expect((await world.row()).reserved?.skipped).toEqual({ misfire: 5 });

      await latter.declares();
      await world.clock.advance(CLAIM_OVER);
      await latter.looks();
      await world.worksOff();

      expect(world.started).toHaveLength(started);
      const lost = started === 1 ? { misfire: 5 } : { misfire: 5, dropped: 1 };
      expect(world.skipped()).toEqual(lost);
    },
  );

  it.each(STOPS)(
    "R2: it %s before the enqueue — the execution is cancelled and the slot told",
    async (_name, next) => {
      const { world, former, latter } = await deployment(kind, { tenant: FORMER }, next);
      const wakes = former.holds("before enqueue");
      await former.looks();

      await latter.declares();
      await world.clock.advance(CLAIM_OVER);
      await latter.looks();
      wakes();
      await settled();
      await world.worksOff();

      expect([...world.cancelled]).toEqual(["e-1"]);
      expect([world.started, world.skipped()]).toEqual([[], { dropped: 1 }]);
      expect(world.entries.map(({ code }) => code)).toContain("schedule.reservation-given-up");
    },
  );

  it("14, R3: the cadence changes during an evaluation — the old one writes nothing, the slot is decided by the new", async () => {
    const ten = await deployment(kind, {}, { every: minutes(10) });
    const wakes = ten.former.holds("before reserveFire");
    await ten.former.looks();
    await ten.latter.declares();
    wakes();
    await settled();
    await ten.latter.looks();
    await ten.world.worksOff();
    expect([ten.world.started, ten.world.skipped()]).toEqual([[], { misfire: 1 }]);

    const one = await deployment(kind, {}, { every: minutes(1) });
    await one.latter.declares();
    await one.latter.looks();
    await one.world.worksOff();
    expect(one.world.started.map(({ slotAt }) => slotAt)).toEqual([slot("09:05")]);
    expect(one.world.skipped()).toEqual({});
  });

  it.each([
    ["another cadence", { every: minutes(7) }, { misfire: 4 }, []],
    ["no schedule", "none", {}, [[slot("09:10"), 3]]],
    ["it disabled", { enabled: false }, {}, [[slot("09:10"), 3]]],
  ] as const)(
    "the slots that came after a reserved one are told by the cadence they came under: the next build has %s",
    async (_name, next, skipped, left) => {
      const { world, former, latter } = await deployment(kind, {}, next);
      former.holds("after enqueue");
      await former.looks();
      await world.clock.advance(minutes(22));

      // the declaration answers them, and the sync logs what it answers (schedule-sync.test.ts)
      const { dropped } = await latter.declares();
      await latter.looks();
      await latter.looks();
      await world.worksOff();

      expect(world.started.map(({ slotAt }) => slotAt)).toEqual([slot("09:05")]);
      expect(world.skipped()).toEqual(skipped);
      expect(
        dropped.map(({ slotAt, rest }) => [slotAt.getTime(), countOfRest(slotAt, rest)]),
      ).toEqual(left);
    },
  );

  it.each(["before enqueue", "after enqueue"] as const)(
    "slots missed while a calendar search was not over are told once, though the instance that reserved the latest dies %s",
    async (moment) => {
      const { world, former } = await deployment(kind, {}, {});
      const store = world.stores.schedules;
      const [claimed] = await store.claimDue(APPLICATION, {
        ...{ instanceId: "searching", build: V1, holdFor: () => seconds(30), limit: 1 },
      });
      if (claimed === undefined) throw new Error("its slot is due");
      const search = { slotAt: new Date(slot("09:05")), until: new Date(slot("09:05") + days(1)) };
      await store.commitEvaluation(claimed.claim, {
        ...{ nextFireAt: claimed.claimedAt, search, activeExecutionId: undefined },
        bufferedSlotAt: undefined,
      });
      await world.clock.advance(minutes(26));
      former.holds(moment);
      await former.looks();
      expect((await world.row()).reserved).toMatchObject({ skipped: { misfire: 5 } });

      await world.clock.advance(CLAIM_OVER);
      const second = world.instance({ build: V1, meta: {} }, "second");
      await second.looks();
      await second.looks();
      await world.worksOff();

      expect(world.started.map(({ slotAt }) => slotAt)).toEqual([slot("09:30")]);
      expect(world.skipped()).toEqual({ misfire: 5 });
    },
  );

  it.each(["before enqueue", "after enqueue"] as const)(
    "slots of a cadence this build cannot read are told once, though the instance that found them dies %s",
    async (moment) => {
      const { world, former } = await deployment(kind, {}, {});
      const { application: _application, isPaused: _isPaused, ...row } = await world.row();
      const unread = { ...row, cadence: "every new moon" };
      await world.stores.schedules.declare(APPLICATION, [unread], V1);
      await world.clock.advance(minutes(8));
      await former.declares();
      former.holds(moment);
      await former.looks();

      await world.clock.advance(CLAIM_OVER);
      const second = world.instance({ build: V1, meta: {} }, "second");
      await second.looks();
      await second.looks();
      await world.worksOff();

      expect(world.started.map(({ slotAt }) => slotAt)).toEqual([slot("09:05")]);
      const told = world.entries.filter(({ message }) => message.includes("every new moon"));
      expect(told.map(({ code }) => code)).toEqual(["schedule.slots-skipped"]);
    },
  );

  it("14: a reserved slot the new cadence does not have is cancelled and told; one it has fires under its id", async () => {
    for (const [every, starts, skipped] of [
      [10, [], { dropped: 1 }],
      [1, ["e-1"], {}],
    ] as const) {
      const { world, former, latter } = await deployment(kind, {}, { every: minutes(every) });
      former.holds("before enqueue");
      await former.looks();
      await latter.declares();
      await latter.looks();
      await world.worksOff();

      expect(world.started.map(({ executionId }) => executionId)).toEqual(starts);
      expect(world.skipped()).toEqual(skipped);
    }
  });

  it("8, Q1: a slot the former tenant's root holds is not started again, is told, and nothing of that root is named", async () => {
    const { world, former } = await deployment(kind, { tenant: { tenantId: "latter" } }, "none");
    await world.takesSlot({ tenantId: "former", executionId: "e-former" }, slot("09:05"));
    await former.looks();

    expect(world.skipped()).toEqual({ dropped: 1 });
    expect([...world.cancelled]).toEqual(["e-1"]);
    expect(await world.row()).toMatchObject({ lastSlotAt: new Date(slot("09:05")) });
    expect(JSON.stringify([await world.row(), world.entries])).not.toContain("e-former");
    await world.worksOff();
    expect(world.started).toMatchObject([{ tenantId: "former" }]);
  });

  it("8: another root of the tenant holds the slot — it is the one written down, and this one is cancelled", async () => {
    const { world, former } = await deployment(kind, {}, "none");
    const other = world.instance({ build: V1, meta: {} }, "other");
    const wakes = other.holds("before enqueue");
    await other.looks();
    await world.takesSlot({ tenantId: "default", executionId: "e-lost" }, slot("09:05"));
    wakes();
    await settled();

    expect((await world.row()).activeExecutionId).toBe("e-lost");
    expect([...world.cancelled]).toEqual(["e-1"]);
    await world.clock.advance(CLAIM_OVER);
    expect(await former.looks()).toBe(false);
  });

  it("15: a rollback — the old build fires again once the new one is gone, and no slot twice", async () => {
    const { world, former, latter } = await deployment(kind, {}, {});
    await latter.declares();
    await former.declares();
    expect(await former.looks()).toBe(false);
    await latter.looks();

    await former.declares([V2]);
    await former.looks();
    await world.worksOff();
    expect(world.started).toHaveLength(1);

    await world.clock.advance(minutes(5));
    expect([await latter.looks(), await former.looks()]).toEqual([false, true]);
    await world.worksOff();
    expect(world.started.map(({ slotAt }) => slotAt)).toEqual([slot("09:05"), slot("09:10")]);
  });

  it("R16: a buffered slot does not outlive the schedule's months of being disabled", async () => {
    const buffers = { overlapPolicy: ScheduleOverlapPolicy.BufferOne };
    const { world, former, latter } = await deployment(kind, buffers, {
      ...buffers,
      enabled: false,
    });
    await former.looks();
    await world.works();
    await world.clock.advance(minutes(5));
    await former.looks();
    expect((await world.row()).bufferedSlotAt).toEqual(new Date(slot("09:10")));

    const { dropped } = await latter.declares();
    expect(dropped.map(({ slotAt }) => slotAt.getTime())).toEqual([slot("09:10")]);
    await world.clock.advance(days(90));
    const again = world.instance(
      { build: { buildId: "build-3", buildSequence: 3 }, meta: buffers },
      "again",
    );
    await again.declares();
    await again.looks();
    expect(world.started).toHaveLength(1);
  });

  it("CatchUpOne: a slot that came under the old definition fires under the new, once", async () => {
    const catches = { misfirePolicy: ScheduleMisfirePolicy.CatchUpOne };
    const { world, latter } = await deployment(kind, catches, { ...catches, every: minutes(15) });
    await world.clock.advance(days(2));
    await latter.declares();
    await latter.looks();
    await latter.looks();
    await world.worksOff();
    // 577 slots of the old cadence came, 09:05 to 09:05 two days later; 09:00 is the latest of them the new one has, the others are told
    expect(world.started.map(({ slotAt }) => slotAt)).toEqual([slot("09:00") + days(2)]);
    expect(world.skipped()).toEqual({ misfire: 576 });
  });
});
