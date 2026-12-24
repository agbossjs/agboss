/**
 * #1615 AC2: an instance dies or stalls at each step of a fire, on both core stores: the slot starts one execution, or none and is
 * told. The numbers are those of the table of cases in the pull request.
 */
import { describe, expect, it } from "vitest";
import { ScheduleMisfirePolicy } from "../../src/schedules/schedule-policies.js";
import type { ScheduleMeta } from "../../src/schedules/schedule.decorator.js";
import { days, minutes, seconds } from "../../src/units/index.js";
import { settled, V1, type Moment } from "./support/firing-world-instance.js";
import { STORE_KINDS, type StoreKind } from "./support/firing-world-stores.js";
import { FiringWorld } from "./support/firing-world.js";

const slot = (time: string): number => Date.parse(`2026-01-05T${time}:00.000Z`);

/** Two instances of one build whose schedule is due since 09:05. */
async function dueWorld(kind: StoreKind, meta: Partial<ScheduleMeta> = {}) {
  const world = new FiringWorld(kind);
  const [first, second] = ["a", "b"].map((name) => world.instance({ build: V1, meta }, name));
  if (first === undefined || second === undefined) throw new Error("two instances");
  await first.declares();
  await world.clock.advance(minutes(4.5));
  return { world, first, second };
}

const CLAIM_OVER = seconds(31);

describe.each(STORE_KINDS)("#1615: an instance dies on the way of a fire (%s)", (kind) => {
  it("1: while the input is made — nothing was started, the next one fires the slot", async () => {
    const { world, second } = await dueWorld(kind);
    const hangs = { build: V1, meta: {}, buildInput: () => new Promise(() => undefined) };
    await world.instance(hangs).looks();
    expect((await world.row()).reserved).toBeUndefined();

    expect(await second.looks()).toBe(false);
    await world.clock.advance(CLAIM_OVER);
    await second.looks();
    await world.worksOff();

    expect(world.started.map(({ slotAt }) => slotAt)).toEqual([slot("09:05")]);
  });

  const moments: readonly (readonly [string, Moment, string])[] = [
    ["2", "before reserveFire", "e-2"],
    ["3", "after reserveFire", "e-1"],
    ["3", "before enqueue", "e-1"],
    ["4, 5", "after enqueue", "e-1"],
    ["4", "before commitEvaluation", "e-1"],
  ];
  it.each(moments)(
    "%s: %s — one execution, and the stalled one that wakes adds none",
    async (_case, moment, id) => {
      const { world, first, second } = await dueWorld(kind);
      const wakes = first.holds(moment);
      await first.looks();

      await world.clock.advance(CLAIM_OVER);
      await second.looks();
      wakes();
      await settled();
      await world.worksOff();

      expect(world.started.map(({ executionId }) => executionId)).toEqual([id]);
      expect(await world.row()).toMatchObject({
        ...{ activeExecutionId: id, lastSlotAt: new Date(slot("09:05")) },
        nextFireAt: new Date(slot("09:10")),
      });
      expect((await world.row()).reserved).toBeUndefined();
      expect(world.skipped()).toEqual({});
    },
  );

  it("5: the answer of the commit is lost — the slot is in the ledger and is not looked at again", async () => {
    const { world, first, second } = await dueWorld(kind);
    first.holds("after commitEvaluation");
    await first.looks();
    await world.clock.advance(CLAIM_OVER);

    expect(await second.looks()).toBe(false);
    await world.worksOff();
    expect(world.started).toHaveLength(1);
  });

  it("3, 17: too late, the reserved one is cancelled, then given up: a late enqueue starts nothing", async () => {
    const { world, first, second } = await dueWorld(kind);
    const wakes = first.holds("before enqueue");
    await first.looks();

    await world.clock.advance(minutes(16));
    await second.looks();
    expect([...world.cancelled]).toEqual(["e-1"]);
    expect(world.skipped()).toEqual({ misfire: 1 });
    wakes();
    await settled();
    await world.worksOff();
    expect(world.started).toEqual([]);

    await second.looks();
    await world.worksOff();
    expect(world.started.map(({ slotAt }) => slotAt)).toEqual([slot("09:20")]);
  });

  it("3: CatchUpOne has no grace — the reserved slot fires whatever its age, under its id", async () => {
    const { world, first, second } = await dueWorld(kind, {
      misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
    });
    first.holds("before enqueue");
    await first.looks();

    await world.clock.advance(days(3));
    await second.looks();
    await world.worksOff();
    expect(world.started).toMatchObject([{ executionId: "e-1", slotAt: slot("09:05") }]);
  });

  /** The slot is reserved, its enqueue stalls, and the schedule is disabled: another instance gives the slot up while the claim it was reserved under would still hold. */
  async function givenUpInTime(moment: Moment) {
    const { world, first } = await dueWorld(kind);
    const enqueues = first.holds("before enqueue");
    await first.looks();
    const off = world.instance({ build: V1, meta: { enabled: false } }, "off");
    await off.declares();
    const goesOn = off.holds(moment);
    await off.looks();
    return { world, enqueues, goesOn, off };
  }

  it("17, Q3: the enqueue lands between the decision and the cancel mark — the root is withdrawn, the slot stays taken", async () => {
    const { world, enqueues, goesOn } = await givenUpInTime("before mark");
    enqueues();
    await settled();
    goesOn();
    await settled();

    const row = await world.stores.queue.findByTenantIdAndExecutionId("default", "e-1");
    expect([row?.status, row?.payload]).toEqual(["cancelled", null]);
    await world.worksOff();
    expect(world.started).toEqual([]);
    expect(world.skipped()).toEqual({ dropped: 1 });
  });

  it("17: a worker claims that root before the withdrawal — it is written down, and ends cancelled", async () => {
    const { world, enqueues, goesOn, off } = await givenUpInTime("before mark");
    const withdraws = off.holds("before withdraw");
    enqueues();
    await settled();
    goesOn();
    await settled();

    expect(await world.works()).toBeUndefined();
    withdraws();
    await settled();
    expect(world.started).toEqual([]);
    const row = await world.row();
    expect([row.reserved, row.activeExecutionId]).toEqual([undefined, "e-1"]);
  });

  it("6: of two that look at once one has the schedule", async () => {
    const { world, first, second } = await dueWorld(kind);
    const looks = await Promise.all([first.looks(), second.looks()]);

    expect(looks.filter(Boolean)).toHaveLength(1);
    await world.worksOff();
    expect(world.started).toHaveLength(1);
  });

  it("10: an outage of a year is one look, one run and one count", async () => {
    const { world, second } = await dueWorld(kind);
    await world.clock.advance(days(365));
    await second.looks();
    await world.worksOff();

    expect(world.started).toHaveLength(1);
    expect(world.skipped()).toEqual({ misfire: (365 * 24 * 60) / 5 });
  });

  it("the slot is told in the store's time: an instance has no clock of its own to fire by", async () => {
    const { world, first } = await dueWorld(kind);
    const [claimed] = await world.stores.schedules.claimDue("firing-world", {
      ...{ instanceId: "x", build: V1, limit: 1, holdFor: () => seconds(1) },
    });
    expect(claimed?.claimedAt).toEqual(world.clock.now());
    await world.clock.advance(seconds(2));
    await first.looks();
    expect((await world.row()).lastFiredAt).toEqual(world.clock.now());
  });
});
