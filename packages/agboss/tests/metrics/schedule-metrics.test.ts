/**
 * #1615 AC4: the metrics of the schedules. Every instance reads how many are due from the store, the one that starts a slot's
 * execution counts it, and the slots that start nothing are counted by reason: the numbers the log tells.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { logged, resetLogged } from "../helpers/log.js";
import {
  CONTROLLED,
  CONTROLLED_IDEMPOTENCY_VARIABLE,
  controlledApplication,
  tickedSchedule,
  ticks,
} from "../schedules/fixtures/controlled.application.js";
import { ended, pass, resetRuns, runs } from "../schedules/fixtures/firing.application.js";
import {
  acrossInstances,
  collect,
  collectAll,
  instanceMeters,
  totalOf,
  valueOf,
  type InstanceMeter,
} from "./support/metric-reader.js";

const DUE = "agboss.cluster.schedules.due";
const FIRED = "agboss.instance.schedules.fired";
const SKIPPED = "agboss.instance.schedules.skipped";
const WAKE = "agboss.cluster.wake_demand";
const NAME = "five-schedule";
const OF_SCHEDULE = {
  schedule: NAME,
  workflow: "controlled-workflow",
  start: "slot-workflow-start",
};

beforeEach(() => {
  resetRuns();
  resetLogged();
  ticks.length = 0;
  vi.stubEnv(CONTROLLED_IDEMPOTENCY_VARIABLE, "the-operator-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** An instance that is asked and a worker, each with a meter of its own. */
const pair = () => {
  const meters = instanceMeters(2);
  return {
    meters,
    options: {
      storage: "listed" as const,
      instances: [
        { role: ExecutionRole.Ingress, meterProvider: meters[0]?.provider },
        { role: ExecutionRole.Worker, meterProvider: meters[1]?.provider },
      ],
    },
  };
};

async function up(apps: readonly TestApp[]): Promise<TestApp> {
  for (const app of apps) await app.ready();
  return definedOf(apps[0], "the test runs two instances");
}

const workerOf = (meters: readonly InstanceMeter[]): InstanceMeter =>
  definedOf(meters[1], "the worker has a meter");

/** What the log told of the schedule's skipped slots, by reason. */
function toldSkips(): Readonly<Record<string, number>> {
  const told: Record<string, number> = {};
  for (const { code, attributes = {} } of logged) {
    if (code === "schedule.slot-dropped")
      told.dropped = (told.dropped ?? 0) + Number(attributes.dropped);
    if (code !== "schedule.slots-skipped") continue;
    for (const [reason, count] of Object.entries(attributes))
      if (reason !== "schedule") told[reason] = (told[reason] ?? 0) + Number(count);
  }
  return told;
}

async function skipsOf(meter: InstanceMeter): Promise<Readonly<Record<string, number>>> {
  const points = (await collect(meter)).get(SKIPPED)?.points ?? [];
  for (const { attributes } of points) expect(attributes.schedule).toBe(NAME);
  return Object.fromEntries(
    points.map(({ attributes, value }) => [String(attributes.reason), value]),
  );
}

describe("#1615 AC4: what is due", () => {
  const { meters, options } = pair();
  const test = testWith(controlledApplication(tickedSchedule()), options);

  test("every instance reads the store's number, once as itself and once in the wake demand; a paused schedule is none", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    expect(acrossInstances(await collectAll(meters), DUE)).toEqual([0, 0]);

    // nobody claims it: the worker's claims fail
    const store = definedOf(apps[1], "two instances").resolve(ScheduleRepository);
    vi.spyOn(store, "claimDue").mockResolvedValue([]);
    await pass(clock, minutes(6));

    const collections = await collectAll(meters);
    expect(acrossInstances(collections, DUE)).toEqual([1, 1]);
    for (const collected of collections)
      expect(valueOf(collected, WAKE, { queue: "schedules", tier: "default" })).toBe(1);

    await asked.pauseSchedule(NAME);
    expect(acrossInstances(await collectAll(meters), DUE)).toEqual([0, 0]);
  });
});

describe("#1615 AC4: what was started", () => {
  const { meters, options } = pair();
  const test = testWith(controlledApplication(tickedSchedule()), options);

  test("each slot once, on the instance that started it; a run started by hand is no slot", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, minutes(11));
    await asked.triggerScheduleNow(NAME);
    await pass(clock, seconds(30));

    expect(runs.began).toHaveLength(3);
    const [ingress, worker] = await collectAll(meters);
    expect(valueOf(definedOf(worker, "two"), FIRED, OF_SCHEDULE)).toBe(2);
    expect(totalOf(definedOf(worker, "two"), FIRED)).toBe(2);
    expect(totalOf(definedOf(ingress, "two"), FIRED)).toBe(0);
    expect(await skipsOf(workerOf(meters))).toEqual({});
  });
});

describe("#1615 AC4: what was passed over, as the log tells it", () => {
  const { meters, options } = pair();
  const test = testWith(controlledApplication(tickedSchedule()), options);

  test("overlap, paused and misfire, each with its number", async ({ apps, clock }) => {
    const asked = await up(apps);
    const worker = workerOf(meters);
    runs.worksFor = minutes(12);
    await pass(clock, minutes(11));
    expect(await skipsOf(worker)).toEqual({ overlap: 1 });
    await ended(clock);
    await pass(clock, seconds(30));

    await asked.pauseSchedule(NAME);
    await pass(clock, minutes(15));
    await asked.resumeSchedule(NAME);
    await pass(clock, seconds(30));

    const counted = await skipsOf(worker);
    expect(counted.paused).toBe(3);
    expect(counted.misfire).toBeGreaterThan(0);
    expect(counted).toEqual(toldSkips());
  });
});

describe("#1615 AC4: what a deployment dropped", () => {
  const { meters, options } = pair();
  const test = testWith(controlledApplication(tickedSchedule({ enabled: false })), options);

  test("is counted by the instance that declared it", async ({ apps, clock }) => {
    const [asked, second] = apps;
    if (asked === undefined || second === undefined) throw new Error("two instances");
    await asked.ready();
    const older = new Date(clock.now().getTime() - minutes(12));
    await asked.resolve(ScheduleRepository).declare(CONTROLLED, [
      {
        ...{ schedule: NAME, tenantId: "default" },
        ...{ workflow: OF_SCHEDULE.workflow, start: OF_SCHEDULE.start },
        ...{ cadence: "every 300000 ms", timeZone: "UTC", calendar: "none" },
        ...{ overlapPolicy: "skip" as never, isEnabled: true },
        ...{ nextFireAt: older, nextSlotAt: older },
      },
    ]);

    await second.ready();
    await pass(clock, seconds(10));

    const counted = await skipsOf(workerOf(meters));
    expect(counted.dropped).toBeGreaterThan(0);
    expect(counted).toEqual(toldSkips());
  });
});
