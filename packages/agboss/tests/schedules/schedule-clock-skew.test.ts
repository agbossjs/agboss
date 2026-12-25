import { afterEach, beforeEach, describe, expect } from "vitest";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith } from "../../src/testing/index.js";
import { ClockSkew } from "../../src/testing/clock-skew.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { minutes, seconds } from "../../src/units/index.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import {
  pass,
  ranSlots,
  resetRuns,
  scheduledApplication,
  scheduleWith,
} from "./fixtures/firing.application.js";

/**
 * #1614: a worker whose business Clock is skewed ahead of StoreClock past the 30 s lease must still
 * stamp its build against StoreClock when starting a queued root. Comparing the store-stamped
 * `expires_at` against the worker's skewed Clock fenced a brand-new lease (`ExecutionError.Fenced`),
 * leaving the slot unrun until `takeover-limit` held the root and blocked the schedule.
 */
beforeEach(() => {
  resetRuns();
  resetLogged();
});
afterEach(() => {
  resetRuns();
});

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1614: stamp fence uses StoreClock under skewed worker clock (${storage})`, () => {
    testWith(scheduledApplication(storage, [scheduleWith()], [RecordingLogger]), {
      storage: "listed",
      instances: [{ role: ExecutionRole.Worker, clockSkew: ClockSkew.ahead(seconds(35)) }],
    })("a scheduled start runs without being fenced or held", async ({ app, clock, signal }) => {
      await app.ready();
      await pass(clock, minutes(11), signal);

      const slots = ranSlots();
      expect(slots).toContain("2026-01-05T09:05:00.000Z");
      expect(slots).toContain("2026-01-05T09:10:00.000Z");

      const counts = await app.resolve(RootExecutionQueueRepository).countByStatus();
      expect(counts.queued + counts.running).toBe(0);

      const marks = await app
        .resolve(ExecutionLeaseRepository)
        .markedOf({ tenantId: "default", rootExecutionId: "execution-1" });
      expect(marks.hold).toBeUndefined();
      expect(logged.filter(({ code }) => code === "execution.held")).toEqual([]);
    });
  });
