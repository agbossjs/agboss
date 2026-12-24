import type { DroppedSlot, ScheduleRecord, SlotRest } from "./schedule-store-types.js";

/**
 * The slots of a row that had come and nobody looked at (#1615), when a declaration comes: the first of them, and the span the
 * others lie in under the cadence the row had. A store does not know a cadence: whoever evaluates the row, or hears that they
 * were dropped, counts them.
 */

/** A slot, and those that came after it. */
export interface OpenSlots {
  readonly slotAt: Date;
  /** Absent = it alone. */
  readonly rest?: SlotRest | undefined;
}

/** The slots, unless a reserved fire covers them: that one was the latest of its look, which counted those before it (`skipped`). */
export const uncovered = (
  open: OpenSlots | undefined,
  { reserved }: ScheduleRecord,
): OpenSlots | undefined =>
  open !== undefined && reserved !== undefined && open.slotAt <= reserved.slotAt ? undefined : open;

/** What nobody looked at yet and has come by `now`: from the row's next slot on, or from the one its search stands at. */
export function openSlotOf(record: ScheduleRecord, now: Date): OpenSlots | undefined {
  const { cadence, cadenceSince } = record;
  const slotAt = record.nextSlotAt ?? record.search?.slotAt;
  if (slotAt === undefined || slotAt > now) return undefined;
  // a slot of the cadence before, which waits for its calendar: this cadence's come after the change
  const since = cadenceSince !== undefined && slotAt <= cadenceSince ? cadenceSince : undefined;
  return uncovered({ slotAt, rest: { until: now, cadence, since } }, record);
}

/** What a declaration before this one left to be looked at. */
export const passedIn = ({ passedSlotAt, passedRest }: ScheduleRecord): OpenSlots | undefined =>
  passedSlotAt === undefined ? undefined : { slotAt: passedSlotAt, rest: passedRest };

/** The same as the row keeps it. */
export const passedOf = (
  open: OpenSlots | undefined,
): Pick<ScheduleRecord, "passedSlotAt" | "passedRest"> => ({
  passedSlotAt: open?.slotAt,
  passedRest: open?.rest,
});

/** The buffered slot, unless it is the one about to fire, or gave way to it: the reservation counts it then. */
export const bufferedOf = (record: ScheduleRecord): OpenSlots | undefined =>
  uncovered(
    record.bufferedSlotAt === undefined ? undefined : { slotAt: record.bufferedSlotAt },
    record,
  );

export const droppedOf = (
  { schedule, tenantId }: ScheduleRecord,
  slots: readonly (OpenSlots | undefined)[],
): readonly DroppedSlot[] =>
  slots.flatMap((open) => (open === undefined ? [] : [{ schedule, tenantId, ...open }]));

/** The latest of the dropped slots, on the row. */
export const latestDropped = (
  { droppedSlotAt }: ScheduleRecord,
  dropped: readonly DroppedSlot[],
): Date | undefined =>
  dropped.reduce<Date | undefined>(
    (latest, { slotAt }) => (latest === undefined || slotAt > latest ? slotAt : latest),
    droppedSlotAt,
  );

/** The slots a schedule that stops, or begins anew, leaves behind. */
export const leftBehind = (record: ScheduleRecord, now: Date): readonly DroppedSlot[] =>
  record.isEnabled
    ? droppedOf(record, [
        ...[uncovered(passedIn(record), record), openSlotOf(record, now)],
        bufferedOf(record),
      ])
    : [];
