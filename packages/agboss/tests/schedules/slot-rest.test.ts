import { describe, expect, it } from "vitest";
import { cadenceSpecOf, slotsOfSpec } from "../../src/schedules/schedule-cadence.js";
import { countOfRest } from "../../src/schedules/slot-rest.js";
import { minutes } from "../../src/units/index.js";

/** #1615: the slots of a cadence that is not declared any more, counted from the text its row kept. */
const at = (time: string): Date => new Date(`2026-01-05T${time}:00.000Z`);

describe("#1615: the slots of a former cadence", () => {
  it("a cadence is read back from its own text", () => {
    const cadences = [
      { every: minutes(7) },
      { cron: "0 9 * * 1-5", timeZone: "Europe/Berlin" },
      { cron: "*/20 8-10 * * *", timeZone: "UTC" },
    ];
    const from = at("07:00").getTime();
    expect(cadences.map((one) => slotsOfSpec(cadenceSpecOf(one))?.next(from))).toEqual([
      Math.ceil((from + 1) / minutes(7)) * minutes(7),
      at("08:00").getTime(),
      at("08:00").getTime(),
    ]);
  });

  it("counts what came after the slot, up to the change and with it", () => {
    const cadence = cadenceSpecOf({ every: minutes(5) });
    const count = (until: string) => countOfRest(at("09:10"), { until: at(until), cadence });
    expect([count("09:14"), count("09:15"), count("09:27")]).toEqual([0, 1, 3]);
    const cron = cadenceSpecOf({ cron: "30 9 * * *", timeZone: "Europe/Berlin" });
    expect(countOfRest(at("08:30"), { until: at("23:59"), cadence: cron })).toBe(0);
  });

  it("a slot without others is alone", () => {
    expect(countOfRest(at("09:10"), undefined)).toBe(0);
  });

  it.each([
    "every 0 ms",
    "every new moon",
    "every 5 ms and more",
    "prefix every 5 ms",
    'cron "* * *" in UTC',
    'cron "0 0 30 2 *" in UTC',
    'cron "0 9 * * *" in Mars/Olympus',
  ])("a cadence this build cannot read is not guessed at: %s", (cadence) => {
    expect(countOfRest(at("09:10"), { until: at("10:00"), cadence })).toBeUndefined();
  });
});
