/** #1615: this version has no scheduler, so an application that counts on a schedule does not start; one that switched it off does. */
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import type { Class } from "../../src/components/injection.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { Schedule } from "../../src/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { minutes } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { DigestWorkflow, TickStart } from "./fixtures/digest.js";

@Schedule({ name: "poll-schedule", every: minutes(5), start: TickStart })
class PollSchedule {}

@Schedule({ name: "off-schedule", every: minutes(5), start: TickStart, enabled: false })
class OffSchedule {}

function applicationWith(schedules: readonly Class[]): Class {
  @Application({
    name: "scheduled-application",
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [DigestWorkflow],
    budgets: TEST_BUDGETS,
    schedules,
  })
  class ScheduledApplication {}
  return ScheduledApplication;
}

describe("#1615: an application with a schedule nothing fires", () => {
  it("does not start, and names the schedule that is enabled", async () => {
    const refused = await createTestAppWith(applicationWith([PollSchedule, OffSchedule])).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(ConfigError.Option);
    expect(String(refused)).toContain("poll-schedule would never fire");
    expect(String(refused)).not.toContain("off-schedule");
  });

  it("starts when every schedule is disabled", async () => {
    const app = await createTestAppWith(applicationWith([OffSchedule]));

    await expect(app.close()).resolves.toBeUndefined();
  });
});
