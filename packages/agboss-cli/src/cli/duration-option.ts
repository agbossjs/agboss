import { days, hours, minutes, seconds, workDays, workHours, workMin } from "@agboss/core/units";
import type { Milliseconds, WorkingDuration } from "@agboss/core/units";
import { usageError } from "./errors.js";

/**
 * The duration flag of `agboss pauses reassign --timeout` and `agboss pauses timeout --timeout` (#1624):
 * wall time `30s`, `15m`, `4h`, `2d` (at least `1s`), or working time of the pause's calendar `30wm`, `8wh`,
 * `2wd` (`workMin`, `workHours`, `workDays`). Anything else is `usage.option-value` with the forms.
 */

const FORMS = "30s, 15m, 4h, 2d (wall time, at least 1s) or 30wm, 8wh, 2wd (working time)";

const WALL = { s: seconds, m: minutes, h: hours, d: days } as const;
const WORKING = { wm: workMin, wh: workHours, wd: workDays } as const;

const FORM = /^(\d+(?:\.\d+)?)(s|m|h|d|wm|wh|wd)$/u;

/** `--<option> <text>` as a wall or working duration. */
export function durationOf(
  command: string,
  option: string,
  given: string,
): Milliseconds | WorkingDuration {
  const found = FORM.exec(given.trim());
  const amount = found === null ? Number.NaN : Number(found[1]);
  const unit = found?.[2];
  if (unit === undefined || !(amount > 0))
    throw usageError(
      command,
      "usage.option-value",
      `option --${option} needs a duration like ${FORMS}, got "${given}"`,
    );
  if (unit in WORKING) return WORKING[unit as keyof typeof WORKING](amount);
  const wall = WALL[unit as keyof typeof WALL](amount);
  if (wall < 1000)
    throw usageError(
      command,
      "usage.option-value",
      `option --${option} needs at least 1s, got "${given}"`,
    );
  return wall;
}
