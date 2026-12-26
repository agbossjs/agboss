import { usageError } from "./errors.js";

/** `--since` of the commands that read a window: a time, or how long ago. */

const DAY = 24 * 60 * 60 * 1000;
/** The units of a duration: `7d`, `12h`, `30m`, `2w`. */
const UNITS: Readonly<Record<string, number>> = { m: 60_000, h: 3_600_000, d: DAY, w: 7 * DAY };

/** The time `given` names — an ISO 8601 time, or how long before `now` (`7d`) —, else a usage error of `command`. */
export function sinceTimeOf(command: string, given: string, now: Date): Date {
  const duration = /^(\d+)([mhdw])$/u.exec(given);
  if (duration !== null)
    // Stryker disable next-line StringLiteral: regex group 2 is required ([mhdw]) and always defined on match
    return new Date(now.getTime() - Number(duration[1]) * (UNITS[duration[2] ?? "d"] ?? DAY));
  const at = new Date(given);
  if (!Number.isNaN(at.getTime())) return at;
  throw usageError(
    command,
    "usage.option-value",
    `option --since needs an ISO 8601 time or a duration such as 7d, 12h, 30m, 2w, got "${given}"`,
  );
}
