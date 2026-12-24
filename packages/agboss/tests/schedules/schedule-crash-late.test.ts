/**
 * #1615 AC2: an instance that stalled wakes when others have long decided. What it had made up its mind to do — cancel an
 * execution, queue one — it does no more: on both core stores no live run is cancelled, and no slot starts twice.
 */
import { describe, expect, it } from "vitest";
import type { ScheduleMeta } from "../../src/schedules/schedule.decorator.js";
import { minutes, ms, seconds } from "../../src/units/index.js";
import { HOLD, KEY, settled, V1 } from "./support/firing-world-instance.js";
import { STORE_KINDS, type StoreKind } from "./support/firing-world-stores.js";
import { FiringWorld } from "./support/firing-world.js";

const CLAIM_OVER = ms(HOLD + seconds(1));

/** A slot that is reserved by an instance that died before it queued the run; `off`: an instance whose schedule is disabled. */
async function reservedWorld(kind: StoreKind, meta: Partial<ScheduleMeta> = {}) {
  const world = new FiringWorld(kind);
  const [dead, first] = [world.instance({ build: V1, meta }), world.instance({ build: V1, meta })];
  const off = world.instance({ build: V1, meta: { ...meta, enabled: false } }, "off");
  await dead.declares();
  await world.clock.advance(minutes(4.5));
  const wakes = dead.holds("before enqueue");
  await dead.looks();
  return { world, first, off, wakes, store: world.stores.schedules };
}

describe.each(STORE_KINDS)("#1615: an instance that wakes late (%s)", (kind) => {
  it("N2: a reservation it was about to give up was fired in time meanwhile — the run is not cancelled", async () => {
    const { world, first, off } = await reservedWorld(kind);
    await off.declares();
    const wakes = off.holds("before giveUpReservation");
    await off.looks();
    await first.declares();
    await first.looks();
    const run = await world.works();
    expect(run?.executionId).toBe("e-1");

    wakes();
    await settled();

    expect([...world.cancelled]).toEqual([]);
    expect(await world.row()).toMatchObject({ isEnabled: true, activeExecutionId: "e-1" });
  });

  it.each(["after giveUpReservation", "before mark", "after mark"] as const)(
    "N2: stalled %s — the schedule is enabled again in time, and the execution given up is not fired by anyone",
    async (moment) => {
      const { world, first, off } = await reservedWorld(kind);
      await off.declares();
      const wakes = off.holds(moment);
      await off.looks();
      await first.declares();
      await first.looks();
      await world.worksOff();
      expect(world.started).toEqual([]);
      expect(world.skipped()).toEqual({ dropped: 1 });

      wakes();
      await settled();
      await world.worksOff();

      expect(world.started).toEqual([]);
      expect((await world.row()).reserved).toBeUndefined();
    },
  );

  it("N2: paused after the decision — it is not kept for the end of the pause, and catch-up does not fire it", async () => {
    const { world, first, off, store } = await reservedWorld(kind);
    await off.declares();
    off.holds("before mark");
    await off.looks();
    await first.declares();
    await store.pause(KEY);
    await first.looks();
    expect((await world.row()).reserved).toBeUndefined();

    await store.resume(KEY, { catchesUp: true });
    await first.looks();
    await world.worksOff();
    expect(world.started.map(({ executionId }) => executionId)).not.toContain("e-1");
  });

  it("N2: the slot is another root's, its own reservation is another instance's by now — nothing is cancelled", async () => {
    const world = new FiringWorld(kind);
    const [first, second] = [
      world.instance({ build: V1, meta: {} }),
      world.instance({ build: V1, meta: {} }),
    ];
    await first.declares();
    await world.clock.advance(minutes(4.5));
    const wakes = first.holds("after enqueue");
    const slotAt = Date.parse("2026-01-05T09:05:00.000Z");
    await world.takesSlot({ tenantId: "default", executionId: "stranger" }, slotAt);
    await first.looks();
    await world.worksOff();
    await world.clock.advance(CLAIM_OVER);
    // the queue forgot the stranger: the slot is free, and in time for the next claimer
    await world.stores.queue.deleteExpiredBefore(world.clock.now(), []);
    await second.looks();
    expect((await world.works())?.executionId).toBe("e-1");

    wakes();
    await settled();

    expect([...world.cancelled]).toEqual([]);
  });

  it("N4: its enqueue comes when the run was over and swept — it is refused, and the slot ran once", async () => {
    const { world, first, wakes } = await reservedWorld(kind);
    await world.clock.advance(CLAIM_OVER);
    await first.looks();
    await world.worksOff();
    await world.clock.advance(CLAIM_OVER);
    await world.sweeps();
    expect((await world.stores.queue.countByStatus()).queued).toBe(0);

    wakes();
    await settled();
    await world.worksOff();

    expect(world.started.map(({ executionId }) => executionId)).toEqual(["e-1"]);
  });

  it("N4: an enqueue that comes after its claim, with nobody else there, is refused; the next look fires the slot", async () => {
    const { world, first, wakes } = await reservedWorld(kind);
    await world.clock.advance(CLAIM_OVER);
    wakes();
    await settled();
    await world.worksOff();
    expect(world.started).toEqual([]);

    await first.looks();
    await world.worksOff();
    expect(world.started.map(({ executionId }) => executionId)).toEqual(["e-1"]);
  });
});
