/**
 * #1624 AC1: the duration flag of `agboss pauses reassign --timeout` and `agboss pauses timeout --timeout`: wall time
 * `30s 15m 4h 2d` (at least 1s) or working time `30wm 8wh 2wd`; anything else is `usage.option-value` with the forms.
 */
import { describe, expect, it } from "vitest";
import { isWorkingDuration, workDays, workHours, workMin } from "@agboss/core/units";
import { durationOf } from "../../src/cli/duration-option.js";
import { CliError } from "../../src/cli/errors.js";

const refusalOf = (given: string): CliError => {
  try {
    durationOf("pauses timeout", "timeout", given);
  } catch (error) {
    if (error instanceof CliError) return error;
  }
  throw new Error(`"${given}" was taken`);
};

describe("AC1: durationOf", () => {
  it.each([
    ["1s", 1_000],
    ["30s", 30_000],
    ["15m", 900_000],
    ["4h", 14_400_000],
    ["2d", 172_800_000],
    ["1.5h", 5_400_000],
    [" 2h ", 7_200_000],
  ])("AC1: %s is %i ms of wall time", (given, expected) => {
    expect(durationOf("pauses timeout", "timeout", given)).toBe(expected);
  });

  it("AC1: wm, wh and wd are the pause calendar's working minutes, hours and days", () => {
    const minutes = durationOf("pauses timeout", "timeout", "30wm");
    const hours = durationOf("pauses timeout", "timeout", "8wh");
    const days = durationOf("pauses timeout", "timeout", "2wd");

    expect(isWorkingDuration(minutes) && isWorkingDuration(hours) && isWorkingDuration(days)).toBe(
      true,
    );
    expect(minutes).toEqual(workMin(30));
    expect(hours).toEqual(workHours(8));
    expect(days).toEqual(workDays(2));
  });

  it.each(["", "h", "3", "3x", "0s", "0h", "0wd", "-1h", "1,5h", "1 h", "500ms", "2H", "2hours"])(
    "AC1: %j is usage.option-value, exit 2, with the forms and the option named",
    (given) => {
      const error = refusalOf(given);

      expect(error.code).toBe("usage.option-value");
      expect(error.kind).toBe("usage");
      expect(error.message).toContain("--timeout");
      expect(error.message).toContain("30s, 15m, 4h, 2d");
      expect(error.message).toContain("30wm, 8wh, 2wd");
    },
  );

  it("AC1: the least wall time is 1s, said apart from the form", () => {
    expect(refusalOf("0.5s").message).toContain("at least 1s");
    expect(durationOf("pauses reassign", "timeout", "0.001h")).toBe(3_600);
  });
});

describe("AC1: durationOf, the words", () => {
  it("a form that does not parse says the forms and the text given; one below a second says so", () => {
    expect(refusalOf("3x").message).toBe(
      'option --timeout needs a duration like 30s, 15m, 4h, 2d (wall time, at least 1s) or 30wm, 8wh, 2wd (working time), got "3x" — see agboss help pauses timeout',
    );
    expect(refusalOf("0.5s").message).toBe(
      'option --timeout needs at least 1s, got "0.5s" — see agboss help pauses timeout',
    );
    expect(refusalOf("0.5s").code).toBe("usage.option-value");
  });
});
