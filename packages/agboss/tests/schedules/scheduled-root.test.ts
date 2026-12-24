/**
 * #1615: what a schedule starts is a root like any other. Its queue row says what `app.enqueue`'s says — the tenant the queue
 * is fair between, the build, the payload — and the slot's key besides; and a spent budget refuses it before anything is
 * queued: the slot is tried again while its grace lasts, and is then a misfire that the log names.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { Budget, BudgetPeriod, BudgetScope } from "../../src/budgets/budget.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { minutes, seconds, usd, type Usd } from "../../src/units/index.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import {
  pass,
  ranSlots,
  resetRuns,
  scheduledApplication,
  scheduleWith,
  SlotStart,
} from "./fixtures/firing.application.js";

const allowance = { of: usd(10) };

@Budget({
  name: "slot-tenant-budget",
  scope: BudgetScope.Tenant,
  period: BudgetPeriod.Day,
})
class SlotTenantBudget {
  maxSpend(): Usd {
    return allowance.of;
  }
}

beforeEach(() => {
  resetRuns();
  resetLogged();
  allowance.of = usd(10);
});

const WORKER = { instances: [{ role: ExecutionRole.Worker }] };

/** The rows the instance queues from here on. */
const queuedBy = (app: TestApp) =>
  vi.spyOn(app.resolve(RootExecutionQueueRepository), "enqueue").mock;

describe("#1615: a schedule's root in the queue", () => {
  testWith(scheduledApplication("memory", [scheduleWith()], [RecordingLogger]), WORKER)(
    "is app.enqueue's row with the slot's key added, and the end of the claim until which it may be queued",
    async ({ app, clock }) => {
      await app.ready();
      const { calls } = queuedBy(app);

      await pass(clock, minutes(5));
      await app.enqueue(SlotStart, {
        ...{ scheduleName: "five-schedule", timeZone: "UTC" },
        ...{ scheduledFor: "2026-01-05T09:05:00.000Z", firedAt: "2026-01-05T09:05:00.000Z" },
      } as never);

      const [scheduled, asked] = calls.map(([row]) => row);
      expect(scheduled?.scheduleSlotKey).toBe(
        `scheduled-application:five-schedule:${String(Date.parse("2026-01-05T09:05:00.000Z"))}`,
      );
      const { scheduleSlotKey, executionId, threadId, enqueueUntil, ...said } = scheduled ?? {};
      // claimed at 09:05, for the schedule's 15 s and the store's 15 s
      expect(enqueueUntil).toEqual(new Date("2026-01-05T09:05:30.000Z"));
      expect(asked?.enqueueUntil).toBeUndefined();
      expect([scheduleSlotKey, executionId, threadId].every((one) => one !== undefined)).toBe(true);
      expect(asked).toMatchObject(said);
      expect(said).toMatchObject({ tenantId: "default", tenantWeight: 1, status: "queued" });
    },
  );
});

describe("#1615: a schedule whose budget is spent", () => {
  const spent = testWith(
    scheduledApplication(
      "memory",
      [scheduleWith({ misfireGrace: minutes(2) })],
      [RecordingLogger],
      [...TEST_BUDGETS, SlotTenantBudget],
    ),
    WORKER,
  );

  spent(
    "starts nothing, and tries the slot again within its grace: it runs once there is room",
    async ({ app, clock }) => {
      await app.ready();
      const { calls } = queuedBy(app);
      allowance.of = usd(0);
      await pass(clock, minutes(5) + seconds(45));
      expect(calls).toEqual([]);
      expect(logged.map(({ code }) => code)).toContain("schedule.evaluation-failed");

      allowance.of = usd(10);
      await pass(clock, minutes(1));

      expect(ranSlots()).toEqual(["2026-01-05T09:05:00.000Z"]);
    },
  );

  spent("past the grace the slot is a misfire the log names", async ({ app, clock }) => {
    await app.ready();
    allowance.of = usd(0);
    await pass(clock, minutes(8));

    allowance.of = usd(10);
    await pass(clock, minutes(1));

    expect(ranSlots()).toEqual([]);
    expect(
      logged
        .filter(({ code }) => code === "schedule.slots-skipped")
        .map(({ attributes }) => attributes),
    ).toEqual([{ schedule: "five-schedule", misfire: 1 }]);
  });
});
