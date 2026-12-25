/**
 * #1615: what a schedule starts is a root like any other. Its queue row says what `app.enqueue`'s says — the tenant the queue
 * is fair between, the build, the payload — and the slot's key besides; and a spent budget refuses it before anything is
 * queued: the slot is tried again while its grace lasts, and is then a misfire that the log names.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { Budget, BudgetPeriod, BudgetScope } from "../../src/budgets/budget.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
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

const WORKER = { storage: "listed" as const, instances: [{ role: ExecutionRole.Worker }] };

/** The rows the instance queues from here on. */
const queuedBy = (app: TestApp) =>
  vi.spyOn(app.resolve(RootExecutionQueueRepository), "enqueue").mock;

/** The ids closed from here on: nothing runs under them (#1689). */
const closingOf = (app: TestApp) =>
  vi.spyOn(
    app.resolve(ExecutionLeaseRepository) as Required<ExecutionLeaseRepository>,
    "closeUnusedExecutionId",
  );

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

describe("#1616: a schedule's root among its tenant's", () => {
  const tenant = { tenantId: "acme", weight: 3 };
  testWith(scheduledApplication("memory", [scheduleWith({ tenant })], [RecordingLogger]), WORKER)(
    "counts for its tenant's share as app.enqueue's does",
    async ({ app, clock }) => {
      await app.ready();
      const { calls } = queuedBy(app);

      await pass(clock, minutes(5));

      expect(calls.map(([row]) => [row.tenantId, row.tenantWeight])).toEqual([["acme", 3]]);
    },
  );
});

describe("#1615: the files of a slot's root", () => {
  const kept = testWith(
    scheduledApplication("memory", [scheduleWith({ misfireGrace: minutes(4) })], [RecordingLogger]),
    WORKER,
  );

  kept(
    "go with the slot when it is given up: nothing starts it any more",
    async ({ app, clock }) => {
      await app.ready();
      const queue = vi.spyOn(app.resolve(RootExecutionQueueRepository), "enqueue");
      const dropped = vi.spyOn(app.resolve(FileRepository), "deleteByOwner");
      const closed = closingOf(app);
      const refusal = new Error("the store refused the row");
      queue.mockRejectedValue(refusal);

      await pass(clock, minutes(5));
      const executionId = queue.mock.calls[0]?.[0].executionId;
      expect(dropped).not.toHaveBeenCalled();
      expect(closed).not.toHaveBeenCalled();
      await pass(clock, minutes(5));

      expect(logged.map(({ code }) => code)).toContain("schedule.reservation-given-up");
      expect(dropped.mock.calls).toContainEqual([{ tenantId: "default", ownerId: executionId }]);
      // its cancel mark must outlive a worker that stalled: the id is not closed, or a sweep would collect the mark (#1689)
      expect(closed).not.toHaveBeenCalled();
    },
  );

  kept(
    "go with their id when the store reserves nothing for it: nobody else ever knew it",
    async ({ app, clock }) => {
      await app.ready();
      const reserve = vi.spyOn(app.resolve(ScheduleRepository), "reserveFire");
      const dropped = vi.spyOn(app.resolve(FileRepository), "deleteByOwner");
      const closed = closingOf(app);
      reserve.mockResolvedValueOnce({ kind: "claim-lost" });

      await pass(clock, minutes(5));

      const executionId = reserve.mock.calls[0]?.[1].executionId;
      expect(dropped.mock.calls).toEqual([[{ tenantId: "default", ownerId: executionId }]]);
      expect(closed.mock.calls).toEqual([[{ tenantId: "default", executionId }]]);
    },
  );

  kept(
    "stay when the store says that the slot fired under this very id: the run may still need them",
    async ({ app, clock }) => {
      await app.ready();
      const reserve = vi.spyOn(app.resolve(ScheduleRepository), "reserveFire");
      const dropped = vi.spyOn(app.resolve(FileRepository), "deleteByOwner");
      const closed = closingOf(app);
      reserve.mockImplementationOnce((_claim, { executionId }) =>
        Promise.resolve({ kind: "already-fired", executionId }),
      );

      await pass(clock, minutes(5));

      expect(reserve).toHaveBeenCalled();
      expect(dropped).not.toHaveBeenCalled();
      expect(closed).not.toHaveBeenCalled();
    },
  );

  kept(
    "stay while its reservation is open: whoever has the claim now may have queued this very execution",
    async ({ app, clock }) => {
      await app.ready();
      const queue = vi.spyOn(app.resolve(RootExecutionQueueRepository), "enqueue");
      const reserve = vi.spyOn(app.resolve(ScheduleRepository), "reserveFire");
      const dropped = vi.spyOn(app.resolve(FileRepository), "deleteByOwner");
      const droppedOf = (ownerId: string | undefined) =>
        dropped.mock.calls.filter(([owner]) => owner.ownerId === ownerId);
      queue.mockRejectedValueOnce(new Error("the store refused the row"));

      await pass(clock, minutes(5));
      const executionId = queue.mock.calls[0]?.[0].executionId;
      expect(executionId).toBeDefined();
      expect(droppedOf(executionId)).toEqual([]);

      const before = reserve.mock.calls.length;
      reserve.mockResolvedValueOnce({ kind: "claim-lost" });
      await pass(clock, minutes(1));
      expect(reserve.mock.calls[before]?.[1].executionId).toBe(executionId);
      expect(droppedOf(executionId)).toEqual([]);

      await pass(clock, minutes(1));
      expect(ranSlots()).toEqual(["2026-01-05T09:05:00.000Z"]);
      expect(queue.mock.calls.at(-1)?.[0].executionId).toBe(executionId);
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
