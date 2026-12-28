import {
  addDays,
  localDateAt,
  localEpochOf,
  offsetWindows,
  type LocalDate,
} from "../calendar/time-zones.js";
import { definedOf } from "../infrastructure/clock.js";
import type { CronSpec } from "./cron-parser.js";
import type { RawSlots } from "./raw-slots.js";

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

/** The stretch of local days whose offsets are read at once, so a minute cron asks the zone per stretch, not per slot. */
const STRETCH = 32 * DAY;

/**
 * The instant of a local wall-clock time (read as UTC in `local`) in the zone. A time that falls in a
 * spring-forward gap is the instant of the transition; one that occurs twice in a fall-back overlap is its first pass.
 */
function instantOf(zone: string, local: number): number {
  const start = Math.floor(local / STRETCH) * STRETCH;
  const windows = offsetWindows(zone, start - 2 * DAY, start + STRETCH + 2 * DAY);
  const window = definedOf(
    windows.find((candidate) => local - candidate.offset < candidate.end),
    // Stryker disable next-line StringLiteral: equivalent: unreachable invariant message for offsets under 15 h inside a ±2-day window
    "the windows cover two days either side of a local time, an offset is under 15 hours",
  );
  return Math.max(local - window.offset, window.start);
}

/** The local times of day the hour and minute fields name, in order (ms since midnight). */
const timesOf = (spec: CronSpec): readonly number[] =>
  [...spec.hours]
    .flatMap((hour) => [...spec.minutes].map((minute) => (hour * 60 + minute) * MINUTE))
    .sort((a, b) => a - b);

/**
 * The slots of a cron in the zone. Slots are instants: the minutes of a gap collapse into one slot at the transition, an
 * overlap is read once. `next` looks as far as the horizon; `within` reads each matching date of the span once.
 */
export function cronSlots(spec: CronSpec, zone: string): RawSlots {
  const times = timesOf(spec);
  return {
    next(after) {
      const first = addDays(localDateAt(zone, after), -1);
      for (let offset = 0; offset <= CRON_HORIZON_DAYS; offset++) {
        const date = addDays(first, offset);
        if (!dateMatches(spec, date)) continue;
        const midnight = localEpochOf(date);
        for (const time of times) {
          const slot = instantOf(zone, midnight + time);
          if (slot > after) return slot;
        }
      }
      return undefined;
    },
    within(after, upTo) {
      const last = localEpochOf(addDays(localDateAt(zone, upTo), 1));
      let count = 0;
      let latest: number | undefined;
      let date = addDays(localDateAt(zone, after), -1);
      for (; localEpochOf(date) <= last; date = addDays(date, 1)) {
        if (!dateMatches(spec, date)) continue;
        const midnight = localEpochOf(date);
        for (const time of times) {
          const slot = instantOf(zone, midnight + time);
          if (slot <= (latest ?? after) || slot > upTo) continue;
          count++;
          latest = slot;
        }
      }
      return { count, latest };
    },
  };
}
