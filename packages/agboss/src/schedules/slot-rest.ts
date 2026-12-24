import type { SlotRest } from "../infrastructure/schedule.repository.js";
import { slotsOfSpec } from "./schedule-cadence.js";

/**
 * How many slots of the cadence a schedule had before came after `slotAt`, up to the declaration that ended it (#1615);
 * `undefined`: this build cannot read that cadence, and no number is told then. Slots its calendar closed count too, as in
 * every count of missed slots: the calendar is asked only about one that may fire.
 */
export const countOfRest = (slotAt: Date, rest: SlotRest | undefined): number | undefined =>
  rest === undefined
    ? 0
    : slotsOfSpec(rest.cadence)?.within(
        Math.max(slotAt.getTime(), rest.since?.getTime() ?? 0),
        rest.until.getTime(),
      ).count;
