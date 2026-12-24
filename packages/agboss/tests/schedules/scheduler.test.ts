/**
 * #1615: the scheduler's loop — many schedules due at one instant are taken a few at a time, one that hangs holds no other
 * back, a store that fails does not end the loop, and a stop waits for what is under way and claims nothing more.
 */
import { describe, expect, it, vi } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryScheduleRepository } from "../../src/infrastructure/in-memory-schedule.repository.js";
import type {
  ClaimedSchedule,
  ScheduleBuild,
  ScheduleRepository,
} from "../../src/infrastructure/schedule.repository.js";
import {
  NO_SCHEDULES_EVERY,
  SCHEDULES_AT_ONCE,
  SCHEDULES_EVERY,
  startScheduler,
  type SchedulerParts,
} from "../../src/schedules/scheduler.js";
import { CLAIM_MARGIN } from "../../src/schedules/schedule-policies.js";
import { VirtualClock } from "../../src/testing/clock.js";
import {
  APPLICATION,
  at,
  definitionOf,
  goingOn,
} from "../../src/testing/contracts/schedule-data.js";
import { ms, seconds } from "../../src/units/index.js";
import { recordingLog } from "../helpers/log.js";
import { storeClockOf } from "../helpers/store-clock.js";

const BUILD: ScheduleBuild = { buildId: "build-1", buildSequence: 1 };
const nameOf = (index: number): string => `s${String(index).padStart(3, "0")}-schedule`;

/** `count` schedules, the later named the longer due, and a scheduler of `instances` that takes `takes` for each. */
async function world(count: number, more: Partial<SchedulerParts> = {}) {
  const clock = new VirtualClock(at(10));
  const store: ScheduleRepository = new InMemoryScheduleRepository(
    new InMemoryDatabase(),
    storeClockOf(clock),
  );
  await store.declare(
    APPLICATION,
    Array.from({ length: count }, (_, index) =>
      definitionOf({
        schedule: nameOf(index),
        nextFireAt: new Date(at(9).getTime() - index),
        nextSlotAt: new Date(at(9).getTime() - index),
      }),
    ),
    BUILD,
  );
  const seen = { order: [] as string[], now: 0, most: 0, synced: 0 };
  const stopping = new AbortController();
  const { log, entries } = recordingLog();
  const evaluate = async ({ claim, record }: ClaimedSchedule): Promise<void> => {
    seen.order.push(record.schedule);
    seen.now += 1;
    seen.most = Math.max(seen.most, seen.now);
    await clock.sleep(seconds(1));
    await store.commitEvaluation(claim, goingOn(70));
    seen.now -= 1;
  };
  const start = (instance: string, parts: Partial<SchedulerParts> = {}) =>
    startScheduler({
      ...{ application: APPLICATION, instanceId: instance, store, build: () => BUILD },
      timeouts: new Map(Array.from({ length: count }, (_, index) => [nameOf(index), seconds(15)])),
      sync: {
        run: () => {
          seen.synced += 1;
          return Promise.resolve();
        },
      },
      firing: { evaluate },
      ...{ timer: clock, log, stopping: stopping.signal },
      ...more,
      ...parts,
    });
  return { clock, store, seen, stopping, entries, start };
}

describe("#1615: the scheduler's loop", () => {
  it("a herd of schedules due at once is taken a few at a time, the longest due first, each once", async () => {
    const { clock, seen, stopping, start } = await world(100);
    const loop = start("instance-1");

    for (let second = 0; second < 14; second += 1) await clock.advance(seconds(1));

    expect(seen.most).toBe(SCHEDULES_AT_ONCE);
    expect(seen.order).toEqual(Array.from({ length: 100 }, (_, index) => nameOf(99 - index)));
    stopping.abort();
    await loop.ended;
  });

  it("two instances share the herd: no schedule is evaluated twice", async () => {
    const { clock, seen, stopping, start } = await world(60);
    const loops = [start("instance-1"), start("instance-2")];

    for (let second = 0; second < 6; second += 1) await clock.advance(seconds(1));

    expect(seen.most).toBe(2 * SCHEDULES_AT_ONCE);
    expect(new Set(seen.order).size).toBe(60);
    expect(seen.order).toHaveLength(60);
    stopping.abort();
    await Promise.all(loops.map(({ ended }) => ended));
  });

  it("evaluations that hang hold their own places and no other schedule", async () => {
    const done: string[] = [];
    const { clock, stopping, start } = await world(12, {
      firing: {
        evaluate: async ({ record }) => {
          if (Number(record.schedule.slice(1, 4)) >= 12 - (SCHEDULES_AT_ONCE - 1))
            await clock.sleep(seconds(3_600), stopping.signal);
          done.push(record.schedule);
        },
      },
    });
    const loop = start("instance-1");

    await clock.advance(seconds(1));

    expect(done).toEqual([
      "s004-schedule",
      "s003-schedule",
      "s002-schedule",
      "s001-schedule",
      "s000-schedule",
    ]);
    stopping.abort();
    await loop.ended;
  });

  it("a claim outlasts the schedule's own timeout", async () => {
    const holds: number[] = [];
    const { clock, stopping, start } = await world(1);
    const loop = start("instance-1", {
      store: {
        claimDue: (_, { holdFor }) => {
          holds.push(holdFor(nameOf(0)), holdFor("dropped-schedule"));
          return Promise.resolve([]);
        },
      },
    });
    await clock.advance(ms(0));
    // a schedule the build no longer has is claimed for what it left reserved
    expect(holds).toEqual([seconds(15) + CLAIM_MARGIN, CLAIM_MARGIN]);
    stopping.abort();
    await loop.ended;
  });

  it("a store that fails is logged, and the next look goes on; nothing is claimed before the build is registered", async () => {
    const answers: (() => Promise<never[]>)[] = [
      () => Promise.reject(new Error("the store is away")),
      () => Promise.resolve([]),
    ];
    let calls = 0;
    const build: { ref: ScheduleBuild | undefined } = { ref: undefined };
    const { clock, stopping, start, entries } = await world(1);
    const loop = start("instance-1", {
      build: () => build.ref,
      store: {
        claimDue: () => {
          calls += 1;
          return (answers.shift() ?? (() => Promise.resolve([])))();
        },
      },
    });
    await clock.advance(ms(0));
    expect(calls).toBe(0);

    build.ref = BUILD;
    await clock.advance(SCHEDULES_EVERY);
    await clock.advance(SCHEDULES_EVERY);

    expect(calls).toBe(2);
    expect(entries.map(({ level, code }) => `${level} ${code}`)).toEqual([
      "error schedule.look-failed",
    ]);
    stopping.abort();
    await loop.ended;
  });

  it("a stop claims nothing more and ends with the evaluations under way", async () => {
    const { clock, seen, stopping, start } = await world(20);
    const loop = start("instance-1");
    await clock.advance(ms(0));
    expect(seen.now).toBe(SCHEDULES_AT_ONCE);
    let isEnded = false;
    void loop.ended.then(() => {
      isEnded = true;
    });

    stopping.abort();
    await clock.advance(ms(1));
    expect(isEnded).toBe(false);
    await clock.advance(seconds(1));

    expect(isEnded).toBe(true);
    expect(seen.order).toHaveLength(SCHEDULES_AT_ONCE);
  });

  it("an instance without schedules looks once a minute, for the rows and the fires an older build left", async () => {
    const { clock, store, seen, stopping, start } = await world(0);
    const claims = vi.spyOn(store, "claimDue");
    const loop = start("instance-1");
    await clock.advance(ms(0));
    await clock.advance(ms(NO_SCHEDULES_EVERY - 1));
    expect(seen.synced).toBe(1);
    await clock.advance(ms(1));
    expect([seen.synced, claims.mock.calls.length]).toEqual([2, 2]);
    stopping.abort();
    await loop.ended;
  });
});
