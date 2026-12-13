/**
 * #1552 AC3: the `held-executions` readiness component says how long the oldest hold has been held, in its largest
 * whole unit — never an id or a value (the report itself: tests/pii/held-checkpoint.test.ts).
 */
import { describe, expect, it } from "vitest";
import { shownAge } from "../../src/health/readiness-checks.js";
import { days, hours, minutes, seconds } from "../../src/units/index.js";

describe("#1552 AC3: the oldest hold's age as the readiness report shows it", () => {
  it.each([
    [-5, "0s"],
    [0, "0s"],
    [999, "0s"],
    [seconds(59), "59s"],
    [seconds(60), "1m"],
    [minutes(59) + seconds(59), "59m"],
    [minutes(60), "1h"],
    [hours(47) + minutes(59), "47h"],
    [hours(48), "2d"],
    [days(9) + hours(23), "9d"],
  ])("%d ms reads %s", (age, shown) => {
    expect(shownAge(age)).toBe(shown);
  });
});
