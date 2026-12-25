/**
 * #1615 AC3: `app.eraseData({ tenantId })` ends the tenant's schedules. Nothing fires, the operator's words and the ids of the
 * runs are gone, no call starts it again and no deployment either, until `app.readmitTenant` lets the tenant begin anew.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { EraseStatus, ScheduleError } from "../../src/index.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import type { TestApp } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { logged, resetLogged } from "../helpers/log.js";
import {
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
});

const NAME = "five-schedule";
const TENANT = "default";
const slot = (time: string): string => `2026-01-05T${time}:00.000Z`;
const WORKERS = {
  instances: [{ role: ExecutionRole.Worker }, { role: ExecutionRole.Worker }],
};

async function erased(app: TestApp, clock: VirtualClock): Promise<void> {
  const erasure = app.eraseData({ tenantId: TENANT });
  await pass(clock, minutes(1));
  expect((await erasure).status).toBe(EraseStatus.Completed);
}

const statusIn = async (app: TestApp) =>
  definedOf((await app.listSchedules())[0], "the schedule is declared");

describe("#1615 AC3: a tenant erased through app.eraseData", () => {
  const test = onItsOwn(() => controlledApplication(tickedSchedule()), WORKERS);

  test("its schedule fires no more and shows nothing of it, and no call brings it back", async ({
    apps,
    clock,
  }) => {
    const [first, second] = apps;
    if (first === undefined || second === undefined) throw new Error("two instances");
    await first.ready();
    await pass(clock, minutes(6));
    expect(ranSlots()).toEqual([slot("09:05")]);
    await first.pauseSchedule(NAME, { reason: "the tenant leaves" });

    await erased(first, clock);

    expect(await statusIn(first)).toMatchObject({
      ...{ isErased: true, isPaused: true, isDormant: false, hasBufferedRun: false },
      ...{ pauseReason: undefined, nextFireAt: undefined, activeExecutionId: undefined },
    });
    for (const call of [
      () => first.pauseSchedule(NAME),
      () => first.resumeSchedule(NAME, { catchUp: true }),
      () => first.triggerScheduleNow(NAME),
    ])
      await expect(call()).rejects.toBeInstanceOf(ScheduleError.TenantErased);

    // another instance starts with the same declaration
    await second.ready();
    await pass(clock, minutes(12));

    expect(runs.began).toHaveLength(1);
    expect(await statusIn(second)).toMatchObject({ isErased: true });
  });

  test("readmitted, it goes on from then, by the workers that are up and with no deployment", async ({
    apps,
    clock,
  }) => {
    const [first] = apps;
    if (first === undefined) throw new Error("two instances");
    await first.ready();
    await pass(clock, minutes(6));
    await erased(first, clock);
    await pass(clock, minutes(9));
    expect(runs.began).toHaveLength(1);

    expect(await first.readmitTenant(TENANT, { actor: { id: "ops-7" } })).toBe(true);
    expect(await first.readmitTenant(TENANT)).toBe(false);
    await pass(clock, minutes(5));

    expect(ranSlots()).toEqual([slot("09:05"), slot("09:20")]);
    expect(await statusIn(first)).toMatchObject({ isErased: false, isPaused: false });
    expect(logged.filter(({ code }) => code === "schedule.tenant-readmitted")).toMatchObject([
      { tenantId: TENANT, attributes: { actorId: "ops-7" } },
    ]);
  });
});
