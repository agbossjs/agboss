import type { ScheduleRecord } from "../../../src/infrastructure/schedule.repository.js";

/** How many slots of `every` lie in [from, to]. */
const slotsIn = (every: number, from: number, to: number): number =>
  Math.max(0, Math.floor(to / every) - Math.ceil(from / every) + 1);

/**
 * How many slots a schedule had (#1615) while its cadence changed under it: those of each cadence for as long as it was the
 * schedule's. Each is started or told, once, whoever died on the way.
 */
export class SlotCountModel {
  #due = 0;

  constructor(
    private from: number,
    private every: number,
  ) {}

  /** Another cadence takes over at `at`. */
  retimed(every: number, at: number): void {
    this.#due += slotsIn(this.every, this.from, at);
    this.from = at + 1;
    this.every = every;
  }

  /** Every slot up to the last one the schedule looked at. */
  dueUntil({ lastSlotAt }: ScheduleRecord): number {
    return this.#due + slotsIn(this.every, this.from, lastSlotAt?.getTime() ?? 0);
  }
}
