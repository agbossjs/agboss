import type { WorkingCalendarHandler } from "../calendar/working-calendar.js";
import { NoWorkingTimeError } from "../calendar/working-walk.js";
import { workingMinutes } from "../units/index.js";

/** One working millisecond: the unit has no constructor of its own, a minute over 60,000 is exactly it. */
const ONE_WORKING_MS = workingMinutes(1 / 60_000);

/** What a schedule asks a working calendar (#1615). */
export interface CalendarProbe {
  /** The first working instant at or after `at`; `Infinity` when the calendar has none ahead. */
  nextWorkingAt(at: number): Promise<number>;
}

/** The instant a calendar's answer names: a project's own code may give anything, and a slot is never placed on a guess. */
function openedAt(end: unknown): number {
  if (!(end instanceof Date) || Number.isNaN(end.getTime()))
    throw new TypeError("its working calendar answered no valid Date");
  return end.getTime() - 1;
}

/**
 * The probe of a calendar for a tenant: an instant `t` is working time iff 1 working millisecond after it ends at
 * `t + 1`, so the first working instant at or after `t` is the end of that millisecond, less one.
 */
export function calendarProbeOf(handler: WorkingCalendarHandler, tenantId: string): CalendarProbe {
  return {
    async nextWorkingAt(at) {
      try {
        return openedAt(
          await handler.addWorkingTime({ from: new Date(at), amount: ONE_WORKING_MS, tenantId }),
        );
      } catch (error) {
        if (error instanceof NoWorkingTimeError) return Number.POSITIVE_INFINITY;
        throw error;
      }
    },
  };
}

/** How often one evaluation of a schedule asks its calendar when it gives no `maxCalendarProbes`. */
export const DEFAULT_MAX_CALENDAR_PROBES = 1_000;

/** So many probes and the event loop has a turn: a calendar that answers at once would hold every timer up. */
const PROBES_PER_TURN = 20;

/**
 * The probes of one evaluation: counted, and spread over the turns of the event loop. `isSpent` is for a search to stop at;
 * a question asked past it is still answered.
 */
export class CalendarProbes implements CalendarProbe {
  #asked = 0;

  constructor(
    private readonly probe: CalendarProbe,
    private readonly max: number = DEFAULT_MAX_CALENDAR_PROBES,
  ) {}

  get isSpent(): boolean {
    return this.#asked >= this.max;
  }

  async nextWorkingAt(at: number): Promise<number> {
    this.#asked += 1;
    if (this.#asked % PROBES_PER_TURN === 0)
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    return this.probe.nextWorkingAt(at);
  }
}
