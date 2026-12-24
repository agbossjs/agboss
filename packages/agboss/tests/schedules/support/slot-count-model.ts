import type { ScheduleRecord } from "../../../src/infrastructure/schedule.repository.js";

/** How many slots of `every` lie in [from, to]. */
const slotsIn = (every: number, from: number, to: number): number =>
  Math.max(0, Math.floor(to / every) - Math.ceil(from / every) + 1);

/**
 * How many slots a schedule had (#1615) while its cadence changed under it: each is started or told, once, whoever died on the way.
 * Of the row it reads only how far the schedule had come when a definition took over; the counting is its own.
 */
export class SlotCountModel {
  #due = 0;
  /** A slot that had come under a cadence before, and that the present one does not have. */
  #alone: number | undefined;

  constructor(
    private from: number,
    private every: number,
  ) {}

  /** Another cadence takes over at `at`; `row` is what the schedule was until then. */
  retimed(row: ScheduleRecord, every: number, at: number): void {
    const open = this.#openOf(row);
    if (open === undefined || open !== this.#alone) {
      this.#due += this.#alone === undefined ? 0 : 1;
      this.#due += slotsIn(this.every, this.from, (open ?? this.from) - 1);
      this.#alone = undefined;
    }
    const hasCome = open !== undefined && open <= at;
    this.#alone = hasCome && open % every !== 0 ? open : undefined;
    this.from = hasCome ? open : at + 1;
    this.every = every;
  }

  /** The first slot nobody has decided on yet: neither fired, reserved nor told. */
  #openOf({ passedSlotAt, nextSlotAt, reserved }: ScheduleRecord): number | undefined {
    const open = (passedSlotAt ?? nextSlotAt)?.getTime();
    const taken = reserved?.slotAt.getTime();
    if (open === undefined || taken === undefined || taken < open) return open;
    return (Math.floor(taken / this.every) + 1) * this.every;
  }

  /** Every slot up to the last one the schedule looked at. */
  dueUntil(lastSlotAt: Date | undefined): number {
    if (lastSlotAt === undefined) return this.#due;
    const alone = this.#alone === undefined ? 0 : 1;
    return this.#due + alone + slotsIn(this.every, this.from, lastSlotAt.getTime());
  }
}
