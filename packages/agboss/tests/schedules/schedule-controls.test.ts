/**
 * #1615 AC4: the operator's calls on the schedules' rows. `app.listSchedules` shows what the store has, `app.pauseSchedule` stops
 * a schedule for every instance and keeps the reason masked, `app.resumeSchedule` passes the missed slots over or fires the
 * latest one, and each refusal changes nothing. From an instance that runs no schedule itself.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ScheduleError } from "../../src/index.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import type { TestApp } from "../../src/testing/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import { logged, resetLogged } from "../helpers/log.js";
import {
  CONTROLLED,
  CONTROLLED_IDEMPOTENCY_VARIABLE,
  controlledApplication,
  tickedSchedule,
  ticks,
} from "./fixtures/controlled.application.js";
import { pass, ranSlots, resetRuns, runs } from "./fixtures/firing.application.js";
import { onItsOwn } from "./support/on-its-own.js";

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

const NAME = "five-schedule";
const EMAIL = "jane.roe@example.com";
const slot = (time: string): string => `2026-01-05T${time}:00.000Z`;

const test = onItsOwn(() => controlledApplication(tickedSchedule()), {
  instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }],
});

/** The instance that is asked, and the worker that runs the schedules, both up and the rows declared. */
async function up(apps: readonly TestApp[]): Promise<readonly [TestApp, TestApp]> {
  const [asked, worker] = apps;
  if (asked === undefined || worker === undefined) throw new Error("the test runs two instances");
  await asked.ready();
  await worker.ready();
  return [asked, worker];
}

const statusIn = async (app: TestApp) =>
  definedOf((await app.listSchedules())[0], "the schedule is declared");

const told = (code: string) => logged.filter((entry) => entry.code === code);

const refusalOf = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("#1615 AC4: app.listSchedules", () => {
  test("nothing before a worker declared them, then the schedule as declared and what became of it", async ({
    apps,
    clock,
  }) => {
    const [asked, worker] = apps;
    if (asked === undefined || worker === undefined) throw new Error("two instances");
    await asked.ready();
    expect(await asked.listSchedules()).toEqual([]);

    await worker.ready();
    await pass(clock, seconds(10));

    expect(await asked.listSchedules()).toEqual([
      {
        ...{ name: NAME, workflow: "controlled-workflow", start: "slot-workflow-start" },
        ...{ tenantId: "default", cadence: "every 300000 ms", timeZone: "UTC", enabled: true },
        ...{ isPaused: false, nextFireAt: new Date(slot("09:05")), hasBufferedRun: false },
        ...{ isErased: false, isDormant: false },
      },
    ]);

    await pass(clock, minutes(5));

    expect(await statusIn(asked)).toMatchObject({
      ...{ lastSlotAt: new Date(slot("09:05")), nextFireAt: new Date(slot("09:10")) },
      lastFiredAt: expect.any(Date) as Date,
      activeExecutionId: runs.began[0]?.executionId,
    });
  });
});

describe("#1615 AC4: app.pauseSchedule and app.resumeSchedule", () => {
  test("paused, no instance fires it; resumed, it goes on with the next slot", async ({
    apps,
    clock,
  }) => {
    const [asked] = await up(apps);
    await pass(clock, seconds(10));

    await asked.pauseSchedule(NAME);
    await pass(clock, minutes(12));
    expect(ranSlots()).toEqual([]);
    expect(await statusIn(asked)).toMatchObject({ isPaused: true, enabled: true });

    await asked.resumeSchedule(NAME);
    await pass(clock, minutes(4));

    expect(ranSlots()).toEqual([slot("09:15")]);
    expect(await statusIn(asked)).toMatchObject({ isPaused: false });
  });

  test("resumed with catchUp, the latest slot of the pause fires once, whatever its age", async ({
    apps,
    clock,
  }) => {
    const [asked] = await up(apps);
    await pass(clock, seconds(10));
    await asked.pauseSchedule(NAME);
    await pass(clock, minutes(58));

    await asked.resumeSchedule(NAME, { catchUp: true });
    await pass(clock, seconds(30));

    expect(ranSlots()).toEqual([slot("09:55")]);
  });

  test("the reason is kept as the workflow's PII policies leave it, and gone with the pause", async ({
    apps,
    clock,
  }) => {
    const [asked] = await up(apps);
    await pass(clock, seconds(10));

    await asked.pauseSchedule(NAME, { reason: `asked by ${EMAIL} today` });

    const [row] = await asked.resolve(ScheduleRepository).list(CONTROLLED);
    expect(row?.pauseReason).toMatch(/^asked by .+ today$/);
    expect(row?.pauseReason).not.toContain(EMAIL);
    expect((await statusIn(asked)).pauseReason).toBe(row?.pauseReason);
    expect(JSON.stringify(logged)).not.toContain(EMAIL);

    await asked.pauseSchedule(NAME, { reason: "still" });
    expect(await statusIn(asked)).toMatchObject({ isPaused: true, pauseReason: "still" });
    await asked.resumeSchedule(NAME);
    expect((await statusIn(asked)).pauseReason).toBeUndefined();
  });

  test("a reason nobody here can mask is refused and nothing is changed; without one the pause goes through", async ({
    apps,
  }) => {
    const [asked, worker] = apps;
    if (asked === undefined || worker === undefined) throw new Error("two instances");
    await asked.ready();
    const store = asked.resolve(ScheduleRepository);
    const at = { nextFireAt: new Date(slot("09:05")), nextSlotAt: new Date(slot("09:05")) };
    await store.declare(CONTROLLED, [
      {
        ...{ schedule: NAME, tenantId: "default", workflow: "gone-workflow", start: "gone-start" },
        ...{ cadence: "every 300000 ms", timeZone: "UTC", calendar: "none" },
        ...{ overlapPolicy: "skip" as never, isEnabled: true, ...at },
      },
    ]);

    const refusal = await refusalOf(asked.pauseSchedule(NAME, { reason: EMAIL }));

    expect(refusal).toBeInstanceOf(ScheduleError.ReasonNotMaskable);
    expect(refusal).toMatchObject({
      code: "schedule.reason-not-maskable",
      schedule: NAME,
      workflow: "gone-workflow",
    });
    expect(await statusIn(asked)).toMatchObject({ isPaused: false });
    await asked.pauseSchedule(NAME);
    expect(await statusIn(asked)).toMatchObject({ isPaused: true });
  });

  test("who did it is in the log, not in the store; a resume of a schedule that goes on says nothing", async ({
    apps,
    clock,
  }) => {
    const [asked] = await up(apps);
    await pass(clock, seconds(10));
    const actor = { id: "ops-7", orgId: "acme" };

    await asked.resumeSchedule(NAME, { actor });
    expect(told("schedule.resumed")).toEqual([]);
    await asked.pauseSchedule(NAME, { actor });
    await asked.resumeSchedule(NAME, { actor });

    for (const code of ["schedule.paused", "schedule.resumed"])
      expect(told(code)).toMatchObject([
        {
          level: "info",
          tenantId: "default",
          attributes: { schedule: NAME, actorId: "ops-7", actorOrgId: "acme" },
        },
      ]);
    expect(JSON.stringify(await asked.resolve(ScheduleRepository).list(CONTROLLED))).not.toContain(
      "ops-7",
    );
  });

  test("a schedule nobody declared is refused by its name, and an actor that is nobody before anything is written", async ({
    apps,
    clock,
  }) => {
    const [asked] = await up(apps);
    await pass(clock, seconds(10));

    for (const call of [
      asked.pauseSchedule("other-schedule"),
      asked.resumeSchedule("other-schedule"),
    ]) {
      const refusal = await refusalOf(call);
      expect(refusal).toBeInstanceOf(ScheduleError.Unknown);
      expect(refusal).toMatchObject({ code: "schedule.unknown", schedule: "other-schedule" });
    }
    const nobody = await refusalOf(asked.pauseSchedule(NAME, { actor: { id: " " } }));
    expect(nobody).toMatchObject({ code: "validation.dto-invalid" });
    expect(await statusIn(asked)).toMatchObject({ isPaused: false });
  });

  test("pause and resume refuse a schedule of another tenant, including one moved between the look and the write", async ({
    apps,
    clock,
  }) => {
    const [asked] = await up(apps);
    await pass(clock, seconds(10));
    const store = asked.resolve(ScheduleRepository);
    const moveTo = async (tenantId: string) => {
      const [row] = await store.list(CONTROLLED);
      const moved = definedOf(row, "the schedule is declared");
      await store.declare(CONTROLLED, [{ ...moved, tenantId }], moved.build);
    };

    for (const call of [
      asked.pauseSchedule(NAME, { tenantId: "t-2" }),
      asked.resumeSchedule(NAME, { tenantId: "t-2" }),
    ])
      expect(await refusalOf(call)).toBeInstanceOf(ScheduleError.Unknown);

    const realPause = store.pause.bind(store);
    vi.spyOn(store, "pause").mockImplementationOnce(async (key, reason, expectedTenantId) => {
      await moveTo("t-2");
      return realPause(key, reason, expectedTenantId);
    });
    expect(await refusalOf(asked.pauseSchedule(NAME, { tenantId: "default" }))).toBeInstanceOf(
      ScheduleError.Unknown,
    );
    expect(await statusIn(asked)).toMatchObject({ tenantId: "t-2", isPaused: false });

    await asked.pauseSchedule(NAME, { tenantId: "t-2" });
    const realResume = store.resume.bind(store);
    vi.spyOn(store, "resume").mockImplementationOnce(async (key, options) => {
      await moveTo("default");
      return realResume(key, options);
    });
    expect(await refusalOf(asked.resumeSchedule(NAME, { tenantId: "t-2" }))).toBeInstanceOf(
      ScheduleError.Unknown,
    );
    expect(await statusIn(asked)).toMatchObject({ tenantId: "default", isPaused: true });
  });
});
