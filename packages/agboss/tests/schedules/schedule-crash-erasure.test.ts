/**
 * #1615 AC2: an erasure meets a fire that is under way, on both core stores: nothing runs after its data was erased, no deployment
 * revives an erased tenant's schedule, and a slot whose every trace was erased fires no second time.
 */
import { describe, expect, it } from "vitest";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { ScheduleMisfirePolicy } from "../../src/schedules/schedule-policies.js";
import type { ScheduleMeta } from "../../src/schedules/schedule.decorator.js";
import { minutes } from "../../src/units/index.js";
import { APPLICATION, KEY, settled, V1, V2 } from "./support/firing-world-instance.js";
import { STORE_KINDS, type StoreKind } from "./support/firing-world-stores.js";
import { FiringWorld } from "./support/firing-world.js";

const slot = (time: string): number => Date.parse(`2026-01-05T${time}:00.000Z`);
const TENANT = { kind: ErasureKind.Tenant, tenantId: "default" } as const;

async function dueWorld(kind: StoreKind, meta: Partial<ScheduleMeta> = {}) {
  const world = new FiringWorld(kind);
  const first = world.instance({ build: V1, meta }, "a");
  await first.declares();
  await world.clock.advance(minutes(4.5));
  return { world, first, store: world.stores.schedules };
}

describe.each(STORE_KINDS)("#1615: an erasure meets a fire (%s)", (kind) => {
  it("11, 12: the tenant is erased before or after the reservation — nothing runs, and no build revives it", async () => {
    for (const moment of ["before reserveFire", "before enqueue"] as const) {
      const { world, first } = await dueWorld(kind);
      const wakes = first.holds(moment);
      await first.looks();
      await world.erases(TENANT);
      wakes();
      await settled();
      // R4: under the same name and under another
      const { refused } = await world.instance({ build: V2, meta: {} }).declares();
      expect(refused).toEqual(["five-schedule"]);
      const renamed = world.instance({ build: V2, meta: { name: "new-schedule" } });
      expect((await renamed.declares()).refused).toEqual(["new-schedule"]);
      await world.clock.advance(minutes(20));
      expect(await renamed.looks()).toBe(false);
      await world.worksOff();
      expect(world.started).toEqual([]);
    }
  });

  it("12: the thread of the run is erased before its enqueue — the claim is valid, the slot is told", async () => {
    const { world, first } = await dueWorld(kind);
    const wakes = first.holds("before enqueue");
    await first.looks();
    await world.erases({ kind: ErasureKind.Thread, tenantId: "default", threadId: "th-e-1" });
    wakes();
    await settled();

    expect(world.skipped()).toEqual({ erased: 1 });
    expect(await world.row()).toMatchObject({ lastSlotAt: new Date(slot("09:05")) });
    await world.worksOff();
    expect(world.started).toEqual([]);
  });

  it.each(["after enqueue", undefined] as const)(
    "a root erased while it waits takes its slot key along, the slot stays used (its instance died %s): it fires no second time",
    async (died) => {
      const { world, first } = await dueWorld(kind, {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
      });
      if (died !== undefined) first.holds(died);
      await first.looks();
      expect((await world.stores.queue.countByStatus()).queued).toBe(1);
      await world.erases({ kind: ErasureKind.Thread, tenantId: "default", threadId: "th-e-1" });
      expect((await world.stores.queue.countByStatus()).queued).toBe(0);

      const second = world.instance({
        build: V1,
        meta: { misfirePolicy: ScheduleMisfirePolicy.CatchUpOne },
      });
      for (let look = 0; look < 3; look += 1) {
        await world.clock.advance(minutes(1));
        await second.looks();
      }

      await world.worksOff();
      expect(world.started).toEqual([]);
      const row = await world.row();
      expect(row).toMatchObject({ lastSlotAt: new Date(slot("09:05")) });
      expect(row.reserved).toBeUndefined();
      // the root that was committed had started for the ledger; the other one is told
      expect(world.skipped()).toEqual(died === undefined ? {} : { erased: 1 });
    },
  );

  it.each(Object.values(ScheduleMisfirePolicy))(
    "9, R11: ledger and row of a run are erased, the clock goes back, a build takes over (%s) — its slot fires no second time",
    async (misfirePolicy) => {
      const { world, first, store } = await dueWorld(kind, { misfirePolicy });
      await first.looks();
      await world.worksOff();
      await world.erases({ kind: ErasureKind.Thread, tenantId: "default", threadId: "th-e-1" });
      expect(await store.deleteFiresBefore(APPLICATION, new Date(slot("10:00")))).toBe(0);

      world.clock.setBack(minutes(4));
      await first.looks();
      for (const [sequence, every] of [[2, 5] as const, [3, 1] as const]) {
        const build = { buildId: `build-${String(sequence)}`, buildSequence: sequence };
        const next = world.instance({ build, meta: { misfirePolicy, every: minutes(every) } });
        await next.declares();
        await store.pause(KEY);
        await store.resume(KEY, { catchesUp: true });
        for (let look = 0; look < 4; look += 1) {
          await next.looks();
          await world.clock.advance(minutes(1));
        }
        await world.worksOff();
      }
      const slots = world.started.map(({ slotAt }) => slotAt);
      expect(slots.filter((one) => one === slot("09:05"))).toHaveLength(1);
      expect(new Set(slots).size).toBe(slots.length);
    },
  );
});
