import {
  addDays,
  localDateAt,
  localEpochOf,
  offsetWindows,
  type LocalDate,
} from "../calendar/time-zones.js";
import { definedOf } from "../infrastructure/clock.js";
import type { CronSpec } from "./cron-parser.js";

const DAY = 86_400_000;
const MINUTE = 60_000;

/** How far ahead a search for a slot looks: 8 years + 1 day, so the 2096-2104 leap gap is crossed (#1615). */
export const CRON_HORIZON_DAYS = 8 * 366 + 1;

/** Whether the local date matches the day, month and weekday fields. */
function dateMatches(spec: CronSpec, date: LocalDate): boolean {
  if (!spec.months.has(date.month)) return false;
  const ofMonth = spec.daysOfMonth.has(date.day);
  const ofWeek = spec.daysOfWeek.has(new Date(localEpochOf(date)).getUTCDay());
  return spec.dayFieldsOr ? ofMonth || ofWeek : ofMonth && ofWeek;
}

/**
 * The instant of a local wall-clock time (read as UTC in `local`) in the zone. A time that falls in a
 * spring-forward gap is the instant of the transition; one that occurs twice in a fall-back overlap is its first pass.
 */
function instantOf(zone: string, local: number): number {
  const windows = offsetWindows(zone, local - 2 * DAY, local + 2 * DAY);
  const window = definedOf(
    windows.find((candidate) => local - candidate.offset < candidate.end),
    "the windows cover two days either side of a local time, an offset is under 15 hours",
  );
  return Math.max(local - window.offset, window.start);
}

/**
 * The first slot of a cron strictly after `after` (epoch ms), in the zone; `undefined` when none falls within the
 * horizon. Slots are instants: the minutes of a gap collapse into one slot at the transition, an overlap is read once.
 */
export function nextCronSlot(spec: CronSpec, zone: string, after: number): number | undefined {
  const first = addDays(localDateAt(zone, after), -1);
  const times: number[] = [];
  for (const hour of [...spec.hours].sort((a, b) => a - b))
    for (const minute of [...spec.minutes].sort((a, b) => a - b))
      times.push(hour * 60 * MINUTE + minute * MINUTE);
  for (let offset = 0; offset <= CRON_HORIZON_DAYS; offset++) {
    const date = addDays(first, offset);
    if (!dateMatches(spec, date)) continue;
    for (const time of times) {
      const slot = instantOf(zone, localEpochOf(date) + time);
      if (slot > after) return slot;
    }
  }
  return undefined;
}
