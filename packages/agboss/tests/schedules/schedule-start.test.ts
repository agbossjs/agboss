/** #1615: every listed schedule is created at the start, and one whose `buildInput` no rule could see is refused by its name. */
import { describe, expect, it } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { Schedule, type ScheduleTick } from "../../src/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { minutes } from "../../src/units/index.js";
import { scheduledApplication, scheduleWith, SlotStart } from "./fixtures/firing.application.js";

const inputOf = (tick: ScheduleTick): never =>
  ({
    ...{ scheduleName: tick.scheduleName, timeZone: tick.timeZone },
    scheduledFor: tick.scheduledFor.toISOString(),
    firedAt: tick.firedAt.toISOString(),
  }) as never;

@Schedule({ name: "property-schedule", every: minutes(5), start: SlotStart })
class PropertySchedule {
  readonly buildInput = inputOf;
}

@Schedule({ name: "method-schedule", every: minutes(5), start: SlotStart })
class MethodSchedule {
  buildInput(tick: ScheduleTick): never {
    return inputOf(tick);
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
