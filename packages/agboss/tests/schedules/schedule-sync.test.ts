/**
 * #1615 r3: which build's definitions the store holds. The highest build with a live worker owns the schedules; a build
 * whose workers are all gone after a rollback gives them back to the older one, with a warning; an erased tenant's are not
 * asked for at every look.
 */
import { describe, expect, it } from "vitest";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryScheduleRepository } from "../../src/infrastructure/in-memory-schedule.repository.js";
import { RETRY_REFUSED_EVERY, ScheduleSync } from "../../src/schedules/schedule-sync.js";
import type { ScheduleDefinition } from "../../src/infrastructure/schedule.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import {
  APPLICATION,
  at,
  claimedNames,
  definitionOf,
  claimedNow,
  dueAt,
  FIRE,
  KEY,
  recordIn,
} from "../../src/testing/contracts/schedule-data.js";
import type { BuildRef } from "../../src/turns/index.js";
import { minutes } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { recordingLog } from "../helpers/log.js";

const refOf = (buildSequence: number): BuildRef => ({
  buildId: `build-${String(buildSequence)}`,
  snapshotHash: `snapshot-${String(buildSequence)}`,
  buildSequence,
});

/** One store, the workers alive on it, and a sync per build. */
function world() {
  const clock = new VirtualClock(at(0));
  const store = new InMemoryScheduleRepository(new InMemoryDatabase(), storeClockOf(clock));
  const alive = new Set<number>();
  /** The builds whose live worker is a canary (#1665). */
  const canaries = new Set<number>();
  const { log, entries } = recordingLog();
  const declarations: number[] = [];
  const workerOf = (sequence: number, definitions: readonly ScheduleDefinition[]) => {
    const own = { ref: refOf(sequence) };
    alive.add(sequence);
    const sync = new ScheduleSync({
      builds: {
        application: APPLICATION,
        ref: () => own.ref,
        liveBuilds: () =>
          Promise.resolve(
            [...alive].map((one) => ({
              ...refOf(one),
              ...{ instances: 1, canaryInstances: canaries.has(one) ? 1 : 0 },
            })),
          ),
      },
      store,
      names: definitions.map(({ schedule }) => schedule),
      definitions: () => {
        declarations.push(sequence);
        return Promise.resolve(definitions);
      },
      clock,
      log,
    });
    return { own, run: () => sync.run() };
  };
  const codes = () => entries.map(({ code }) => code);
  return { clock, store, alive, canaries, entries, codes, declarations, workerOf };
}

/** An instance of the build reserves the slot that is due, and dies. */
async function reservedBy(store: InMemoryScheduleRepository, build: BuildRef): Promise<void> {
  const { claim } = await claimedNow(store, build);
  expect(await store.reserveFire(claim, FIRE)).toEqual({ kind: "reserved" });
}

const OLD = definitionOf({ cadence: "every 600000 ms", ...dueAt(10) });
const NEW = definitionOf();

describe("#1615 r3: the schedules of the highest build alive", () => {
  it("declares at the first look, and nothing more while the rows are its own", async () => {
    const { store, declarations, workerOf } = world();
    const worker = workerOf(1, [OLD]);

    await worker.run();
    await worker.run();

    expect(declarations).toEqual([1]);
    expect(await recordIn(store)).toMatchObject({
      build: { buildId: "build-1", buildSequence: 1 },
    });
  });

  it("nothing before the build registered", async () => {
    const { store, workerOf } = world();
    const worker = workerOf(1, [OLD]);
    Reflect.deleteProperty(worker.own, "ref");

    await worker.run();

    expect(await store.list(APPLICATION)).toEqual([]);
  });

  it("in a rolling upgrade the newer build owns the schedule, and the older one does not ask again and again", async () => {
    const { store, codes, declarations, workerOf } = world();
    const old = workerOf(1, [OLD]);
    const next = workerOf(2, [NEW]);
    await old.run();
    await next.run();

    await old.run();
    await old.run();

    expect(declarations).toEqual([1, 2]);
    expect(await recordIn(store)).toMatchObject({
      cadence: NEW.cadence,
      build: { buildSequence: 2 },
    });
    expect(codes()).toEqual([]);
  });

  it("an older instance that starts beside a live newer build takes nothing", async () => {
    const { store, codes, workerOf } = world();
    await workerOf(2, [NEW]).run();

    await workerOf(1, [OLD]).run();

    expect(await recordIn(store)).toMatchObject({
      cadence: NEW.cadence,
      build: { buildSequence: 2 },
    });
    expect(codes()).toEqual([]);
  });

  it("after a rollback the older build runs the schedule with its own definition: one warning, and the row says so", async () => {
    const { store, alive, entries, workerOf } = world();
    const old = workerOf(1, [OLD]);
    await old.run();
    await workerOf(2, [NEW]).run();
    alive.delete(2);

    await old.run();
    await old.run();

    expect(await recordIn(store)).toMatchObject({
      cadence: OLD.cadence,
      nextFireAt: at(10),
      build: { buildId: "build-1", buildSequence: 1 },
      takeover: { from: { buildId: "build-2", buildSequence: 2 }, at: at(0) },
    });
    expect(entries.map(({ code, message }) => ({ code, message }))).toEqual([
      {
        code: "schedule.build-rollback-takeover",
        message:
          "nightly-schedule: build build-2 (sequence 2) has no live worker left; build build-1 (sequence 1) runs the schedule again, as it declares it",
      },
    ]);
  });

  it("#1665: a newer build whose one worker came back as a canary owns nothing any more: the older one takes the schedule back", async () => {
    const { store, canaries, codes, workerOf } = world();
    const old = workerOf(1, [OLD]);
    await old.run();
    await workerOf(2, [NEW]).run();
    canaries.add(2);

    await old.run();

    expect(await recordIn(store)).toMatchObject({
      cadence: OLD.cadence,
      build: { buildSequence: 1 },
    });
    expect(codes()).toEqual(["schedule.build-rollback-takeover"]);
  });

  it("a slot that had come when a build disabled its schedule is warned of, once", async () => {
    const { clock, entries, workerOf } = world();
    await workerOf(1, [NEW]).run();
    await clock.advance(minutes(2));
    const next = workerOf(2, [{ ...NEW, isEnabled: false }]);

    await next.run();
    await next.run();

    expect(entries.map(({ code, message }) => ({ code, message }))).toEqual([
      {
        code: "schedule.slot-dropped",
        message:
          "nightly-schedule: its slot of 2026-01-05T09:00:00.000Z and the 2 after it, up to 2026-01-05T09:02:00.000Z, for tenant t-1 had come and does not fire: build build-2 (sequence 2) disabled the schedule, moved it or gave it other slots or another policy before anyone looked",
      },
    ]);
  });

  it.each([
    ["every 60000 ms", " and the 2 after it, up to 2026-01-05T09:02:00.000Z,"],
    ["every 3600000 ms", ""],
    [
      "every new moon",
      ", and those after it up to 2026-01-05T09:02:00.000Z, of a cadence this build cannot read (every new moon): how many is not known,",
    ],
  ])(
    "the slots of an outage are counted by the cadence of then (%s), or not at all",
    async (cadence, others) => {
      const { clock, entries, workerOf } = world();
      await workerOf(1, [definitionOf({ cadence })]).run();
      await clock.advance(minutes(2));

      await workerOf(2, []).run();

      expect(entries.map(({ code }) => code)).toEqual(["schedule.slot-dropped"]);
      expect(entries[0]?.message).toContain(
        `its slot of 2026-01-05T09:00:00.000Z${others} for tenant`,
      );
    },
  );

  it("of three builds the highest one left takes over, not the lowest", async () => {
    const { store, alive, workerOf } = world();
    const first = workerOf(1, [OLD]);
    const second = workerOf(2, [definitionOf({ cadence: "every 1 ms" })]);
    await first.run();
    await second.run();
    await workerOf(3, [NEW]).run();
    alive.delete(3);

    await first.run();
    expect((await recordIn(store)).build?.buildSequence).toBe(3);
    await second.run();
    await first.run();

    expect((await recordIn(store)).build?.buildSequence).toBe(2);
  });

  it("a rolled-back build's schedules stop when the older build declares none, though it looked first while the newer one was alive", async () => {
    const { store, alive, declarations, codes, workerOf } = world();
    const old = workerOf(1, []);
    await workerOf(2, [NEW]).run();
    await reservedBy(store, refOf(2));
    await old.run();
    expect(await recordIn(store)).toMatchObject({ isEnabled: true, build: { buildSequence: 2 } });
    alive.delete(2);

    await old.run();
    await old.run();

    expect(await recordIn(store)).toMatchObject({
      isEnabled: false,
      build: { buildId: "build-1", buildSequence: 1 },
      reserved: FIRE,
    });
    expect(codes()).toEqual(["schedule.build-rollback-takeover"]);
    expect(declarations).toEqual([2, 1, 1]);
    // the fire it left is this build's to settle: nothing waits for a build that is gone
    expect(await claimedNames(store, { build: refOf(1) })).toEqual([KEY.schedule]);
  });

  it("a schedule only the rolled-back build had stops as well, beside those of the older one", async () => {
    const { store, alive, workerOf } = world();
    const old = workerOf(1, [definitionOf({ schedule: "own-schedule" })]);
    await old.run();
    await workerOf(2, [definitionOf({ schedule: "own-schedule" }), NEW]).run();
    alive.delete(2);
    await old.run();

    expect(await recordIn(store)).toMatchObject({ isEnabled: false, build: { buildSequence: 1 } });
  });

  it("a schedule an older instance added after this build had looked is stopped at the next look", async () => {
    const { store, declarations, workerOf } = world();
    const next = workerOf(2, []);
    await next.run();
    await workerOf(1, [OLD]).run();

    await next.run();
    await next.run();

    expect(await recordIn(store)).toMatchObject({ isEnabled: false, build: { buildSequence: 2 } });
    expect(declarations).toEqual([2, 1, 2]);
  });

  it("the newer build back again takes the schedule at its next look", async () => {
    const { store, alive, workerOf } = world();
    const old = workerOf(1, [OLD]);
    const next = workerOf(2, [NEW]);
    await next.run();
    alive.delete(2);
    await old.run();
    alive.add(2);

    await next.run();
    await old.run();

    const record = await recordIn(store);
    expect(record).toMatchObject({ cadence: NEW.cadence, build: { buildSequence: 2 } });
    expect(record.takeover).toBeUndefined();
  });

  it("a build activated again declares under its new rank", async () => {
    const { store, workerOf } = world();
    const old = workerOf(1, [OLD]);
    await old.run();
    await workerOf(2, [NEW]).run();
    old.own.ref = { ...refOf(1), buildSequence: 3 };

    await old.run();

    expect(await recordIn(store)).toMatchObject({
      cadence: OLD.cadence,
      build: { buildId: "build-1", buildSequence: 3 },
    });
  });

  it("a tenant erased while its worker is up, and readmitted: that worker declares the schedule again within a minute, with no restart", async () => {
    const { clock, store, codes, declarations, workerOf } = world();
    const worker = workerOf(1, [OLD]);
    await worker.run();
    await store.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "t-1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    await worker.run();
    await clock.advance(RETRY_REFUSED_EVERY);
    await worker.run();
    await worker.run();
    expect(codes()).toEqual(["schedule.tenant-erased"]);
    expect(declarations).toHaveLength(2);

    await store.readmitTenant("t-1");
    await clock.advance(RETRY_REFUSED_EVERY);
    await worker.run();

    const row = await recordIn(store);
    expect(row.erasedAt).toBeUndefined();
    expect(row.isPaused).toBe(false);
    expect(declarations).toHaveLength(3);
    await clock.advance(RETRY_REFUSED_EVERY);
    await worker.run();
    expect(declarations).toHaveLength(3);
  });

  it("a schedule of an erased tenant is asked for once a minute and warned of once; readmitted, it runs", async () => {
    const { clock, store, codes, declarations, workerOf } = world();
    await store.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "t-1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    const worker = workerOf(1, [NEW]);
    await worker.run();
    await worker.run();
    expect(declarations).toHaveLength(1);

    await clock.advance(RETRY_REFUSED_EVERY);
    await worker.run();
    expect(declarations).toHaveLength(2);
    expect(codes()).toEqual(["schedule.tenant-erased"]);

    await store.readmitTenant("t-1");
    await clock.advance(RETRY_REFUSED_EVERY);
    await worker.run();

    expect((await recordIn(store)).schedule).toBe(KEY.schedule);
    expect(await claimedNames(store, { build: { buildId: "build-1", buildSequence: 1 } })).toEqual([
      KEY.schedule,
    ]);
  });
});
