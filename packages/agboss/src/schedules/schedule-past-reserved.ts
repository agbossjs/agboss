import type { OpenReservation, ScheduleRecord } from "../infrastructure/schedule.repository.js";
import { ownSlotsOf } from "./former-slots.js";
import { nextDueSlot, type NextDueOptions } from "./schedule-calendar.js";
import { nextOfRow, plannedNextOf } from "./schedule-next.js";
import {
  added,
  ScheduleSkipReason,
  type SchedulePlan,
  type SkippedSlots,
} from "./schedule-plan.js";

/**
 * What a look decides for a schedule whose slot is reserved already (#1615): the slot itself is settled, so what is left is
 * where the schedule goes on, and to tell the slots the look that reserved it skipped, which it wrote on the reservation.
 */

const REASONS: ReadonlySet<string> = new Set(Object.values(ScheduleSkipReason));

const isReason = (reason: string): reason is ScheduleSkipReason => REASONS.has(reason);

/** What the reservation says was skipped. Another build may have written it: a reason this one does not know is a dropped slot. */
const skippedOf = ({ skipped }: Pick<OpenReservation, "skipped">): SkippedSlots =>
  Object.entries(skipped).reduce<SkippedSlots>(
    (all, [reason, count = 0]) =>
      added(all, isReason(reason) ? reason : ScheduleSkipReason.Dropped, count),
    {},
  );

/** The slot when it is newer than the reserved one. */
const newerThan = (slotAt: number, at: Date | undefined): number | undefined =>
  at !== undefined && at.getTime() > slotAt ? at.getTime() : undefined;

/**
 * What comes of a schedule once its reserved slot is settled: its own next slot, or the first past the settled one. Without
 * `options` — the schedule is stopped, or not this build's to plan — the row's own stands.
 */
export async function planPastReserved(
  record: ScheduleRecord,
  reserved: OpenReservation,
  options: NextDueOptions | undefined,
  now: number,
): Promise<SchedulePlan> {
  const slotAt = reserved.slotAt.getTime();
  const own = nextOfRow(record);
  const kept = {
    lastSlotAt: Math.max(slotAt, record.lastSlotAt?.getTime() ?? slotAt),
    bufferedSlotAt: newerThan(slotAt, record.bufferedSlotAt),
    passedSlotAt: newerThan(slotAt, record.passedSlotAt),
    ...{ skipped: skippedOf(reserved), uncounted: reserved.uncounted },
  };
  // the reservation moved the schedule on, and a new cadence begins past it: what is due next stands
  const from = own.nextSlotAt ?? own.search?.slotAt;
  if (from === undefined || from > slotAt) return { ...own, ...kept };
  // a declaration by a clock behind put it back to a slot that is settled: the first look that can goes on past that one
  if (options === undefined) return { nextFireAt: now, ...kept };
  const next = await nextDueSlot(ownSlotsOf(record, options), slotAt);
  const ahead = { ...plannedNextOf(next, now), ...kept };
  return "none" in next ? { ...ahead, dormant: next } : ahead;
}
