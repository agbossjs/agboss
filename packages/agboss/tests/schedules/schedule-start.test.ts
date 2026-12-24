/** #1615: every listed schedule is created at the start, and one whose `buildInput` no rule could see is refused by its name. */
import { describe, expect, it } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { Schedule, type ScheduleTickDto } from "../../src/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { EVERY_FIVE, scheduledApplication, scheduleWith } from "./fixtures/firing.application.js";

@Schedule({ ...EVERY_FIVE, name: "property-schedule" })
class PropertySchedule {
  readonly buildInput = (tick: ScheduleTickDto): ScheduleTickDto => tick;
}

@Schedule({ ...EVERY_FIVE, name: "method-schedule" })
class MethodSchedule {
  buildInput(tick: ScheduleTickDto): ScheduleTickDto {
    return tick;
  }
}

const started = (schedules: readonly Class[]) =>
  createTestAppWith(scheduledApplication("memory", schedules)).then(
    async (app) => {
      await app.close();
      return undefined;
    },
    (error: unknown) => error,
  );

describe("#1615: the start of an application with schedules", () => {
  it("starts with an enabled schedule, a disabled one and one with a buildInput method", async () => {
    const off = scheduleWith({ name: "off-schedule", enabled: false });

    expect(await started([scheduleWith(), off, MethodSchedule])).toBeUndefined();
  });

  it("refuses a buildInput that is a property, and says how to write it", async () => {
    const refused = await started([scheduleWith(), PropertySchedule]);

    expect(refused).toBeInstanceOf(ConfigError.Option);
    expect(String(refused)).toContain(
      "@Schedule PropertySchedule: buildInput is a property — write it as a method",
    );
  });
});
