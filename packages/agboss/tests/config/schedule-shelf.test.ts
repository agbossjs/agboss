/** #1615: the `schedules` shelf of a profile, as the rules, `describe` and the scheduler read it. */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { ProfileError, ProfileErrorReason } from "../../src/config/profile-error.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { describedApplicationOf } from "../../src/describe/application.js";
import {
  NightlySchedule,
  ScheduleShelvesApplication,
} from "./fixtures/schedule-app/schedule.application.js";

const metaUnder = async (profile?: string) => {
  const assembled = await applicationOf(
    ScheduleShelvesApplication,
    profile === undefined ? {} : { profile },
  );
  return assembled.componentOptions.scheduleMetaOf(NightlySchedule);
};

const failureUnder = (profile: string): Promise<unknown> =>
  applicationOf(ScheduleShelvesApplication, { profile }).then(
    () => undefined,
    (error: unknown) => error,
  );

describe("#1615: the schedules shelf", () => {
  it("changes the fields it names, and the declared class never", async () => {
    expect(await metaUnder("off")).toMatchObject({
      enabled: false,
      misfireGrace: 60_000,
      cron: "0 3 * * *",
    });
    expect(await metaUnder()).toMatchObject({ enabled: true, cron: "0 3 * * *" });
  });

  it("a cadence replaces the declared one whole, and a later profile's the earlier's", async () => {
    const often = await metaUnder("often");
    expect([often?.every, often?.cron]).toEqual([600_000, undefined]);

    const later = await metaUnder("often,later");
    expect([later?.every, later?.cron]).toEqual([undefined, "0 5 * * *"]);
  });

  it("describe tells the schedule as the profile leaves it", async () => {
    const assembled = await applicationOf(ScheduleShelvesApplication, { profile: "often,off" });

    expect(describedApplicationOf(assembled).schedules).toMatchObject([
      { name: "nightly-schedule", cadence: "every 600000 ms", enabled: false },
    ]);
  });

  it("the rules read the profile's values", async () => {
    const error = await failureUnder("bad-cron");

    expect(error).toBeInstanceOf(ConfigError.GraphRules);
    expect(String(error)).toContain("[schedule.cron-invalid] nightly-schedule");
  });

  it.each(["both", "empty"])("the profile %s is refused as it is read", async (profile) => {
    expect(await failureUnder(profile)).toBeInstanceOf(ProfileError);
  });

  it("a name no schedule has is refused, with the ones there are", async () => {
    const error = await failureUnder("ghost");

    expect(error).toMatchObject({ reason: ProfileErrorReason.Unknown });
    expect(String(error)).toContain(
      "schedules.ghost-schedule: no such @Schedule in the application — it has: nightly-schedule",
    );
  });
});
