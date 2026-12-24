import type { ScheduleRecord } from "../infrastructure/schedule.repository.js";
import { nextDueSlot, type NextDueOptions } from "./schedule-calendar.js";
import { nextOfRow, plannedNextOf } from "./schedule-next.js";
import {
  added,
  aheadOf,
  isSlotOf,
  ScheduleSkipReason,
  type SchedulePlan,
  type SkippedSlots,
} from "./schedule-plan.js";

/**
 * What a look decides for a schedule whose slot is reserved already (#1615): the slot itself is settled, so what is left is
 * where the schedule goes on, and to tell the slots the look that reserved it passed over and never wrote down.
 */

/** The slot when it is newer than the reserved one. */
const newerThan = (slotAt: number, at: Date | undefined): number | undefined =>
  at !== undefined && at.getTime() > slotAt ? at.getTime() : undefined;

const olderThan = (slotAt: number, at: Date | undefined): number | undefined =>
  at !== undefined && at.getTime() < slotAt ? at.getTime() : undefined;

/** One slot more, told as paused when a pause that was lifted without a catch-up passed over it. */
function alsoTold(
  skipped: SkippedSlots,
  { resumed }: ScheduleRecord,
  at: number | undefined,
  usual: ScheduleSkipReason,
): SkippedSlots {
  if (at === undefined) return skipped;
  const isPassedOver = resumed?.catchesUp === false && at <= resumed.at.getTime();
  return added(skipped, isPassedOver ? ScheduleSkipReason.Paused : usual, 1);
}

/**
 * What comes of a schedule once its reserved slot is settled: its own next slot, or the first past the settled one. Without
 * `options` — the schedule is stopped, or not this build's to plan — the row's own stands.
 */
export async function planPastReserved(
  record: ScheduleRecord,
  options: NextDueOptions | undefined,
  slotAt: number,
  now: number,
): Promise<SchedulePlan> {
  const own = nextOfRow(record);
  const kept = {
    lastSlotAt: Math.max(slotAt, record.lastSlotAt?.getTime() ?? slotAt),
    bufferedSlotAt: newerThan(slotAt, record.bufferedSlotAt),
    passedSlotAt: newerThan(slotAt, record.passedSlotAt),
  };
  const buffered = olderThan(slotAt, record.bufferedSlotAt);
  const passed = olderThan(slotAt, record.passedSlotAt);
  const replaced = alsoTold({}, record, buffered, ScheduleSkipReason.Overlap);
  const { nextSlotAt } = own;
  // a buffered slot fires after the schedule has gone on: what is due next stands
  if (options === undefined || nextSlotAt === undefined || nextSlotAt > slotAt) {
    const skipped = alsoTold(replaced, record, passed, ScheduleSkipReason.Misfire);
    return { ...own, ...kept, skipped };
  }
  const next = await nextDueSlot(options, slotAt);
  // a passed slot the schedule still has is where the look began; another one stands alone
  const isStart = passed !== undefined && isSlotOf(options.slots, passed);
  const from = isStart ? Math.min(passed, nextSlotAt) : nextSlotAt;
  const between = options.slots.within(from - 1, slotAt - 1).count;
  const alone = alsoTold(
    replaced,
    record,
    isStart ? undefined : passed,
    ScheduleSkipReason.Misfire,
  );
  const told = added(alone, ScheduleSkipReason.Misfire, between);
  return { ...plannedNextOf(next, now), ...kept, ...aheadOf(told, next) };
}
