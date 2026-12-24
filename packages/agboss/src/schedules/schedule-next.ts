import type { ScheduleNext } from "../infrastructure/schedule.repository.js";
import type { WholeScheduleNext } from "../infrastructure/schedule-store-types.js";
import {
  isDueSlot,
  isUnfinished,
  type CalendarSearch,
  type NextSlot,
} from "./schedule-calendar.js";

/** Where a schedule goes on (#1615): as an evaluation works it out, and as its row keeps it. */
export interface PlannedNext {
  /** When it is looked at again; none = it is parked. */
  readonly nextFireAt: number | undefined;
  /** The slot that look is for; none = its search is not over, or begins anew. */
  readonly nextSlotAt?: number | undefined;
  readonly search?: CalendarSearch | undefined;
}

/**
 * The next slot, at the time its calendar defers it to; an unfinished search is due at once, to go on with the next look. With no
 * slot to come the schedule is parked: only a change of it or of its calendar, or a resume, makes it look again.
 */
export function plannedNextOf(next: NextSlot, now: number): PlannedNext {
  if (isDueSlot(next)) return { nextFireAt: next.dueAt, nextSlotAt: next.slotAt };
  return isUnfinished(next) ? { nextFireAt: now, search: next.search } : { nextFireAt: undefined };
}

export const dateOf = (at: number | undefined): Date | undefined =>
  at === undefined ? undefined : new Date(at);

/** Where the row stands. */
export const nextOfRow = ({ nextFireAt, nextSlotAt, search }: ScheduleNext): PlannedNext => ({
  nextFireAt: nextFireAt?.getTime(),
  nextSlotAt: nextSlotAt?.getTime(),
  search:
    search === undefined
      ? undefined
      : { slotAt: search.slotAt.getTime(), until: search.until.getTime() },
});

/** The same for the store. */
export const storedNext = ({ nextFireAt, nextSlotAt, search }: PlannedNext): WholeScheduleNext => ({
  nextFireAt: dateOf(nextFireAt),
  nextSlotAt: dateOf(nextSlotAt),
  search:
    search === undefined
      ? undefined
      : { slotAt: new Date(search.slotAt), until: new Date(search.until) },
});
