import type { SQLInputValue } from "node:sqlite";
import type { ScheduleRow } from "../schedule-row.js";
import type { ScheduleRecord, UncountedSlots } from "../schedule-store-types.js";

/** The row the transitions move as the columns of `agboss_schedules` (#1615). */

const ms = (at: Date | undefined): number | undefined => at?.getTime();
const bit = (value: boolean): number => (value ? 1 : 0);

type Columns = Readonly<Record<string, SQLInputValue | undefined>>;

/** Where the row goes on, and what a changed declaration left to be looked at. */
const nextColumnsOf = ({
  nextFireAt,
  nextSlotAt,
  search,
  passedSlotAt,
  passedRest,
}: ScheduleRecord): Columns => ({
  next_fire_at: ms(nextFireAt),
  next_slot_at: ms(nextSlotAt),
  search_slot_at: ms(search?.slotAt),
  search_until: ms(search?.until),
  passed_slot_at: ms(passedSlotAt),
  passed_until: ms(passedRest?.until),
  passed_cadence: passedRest?.cadence,
  passed_since: ms(passedRest?.since),
});

const uncountedText = (slots: UncountedSlots | undefined): string | undefined =>
  slots && JSON.stringify({ from: ms(slots.from), until: ms(slots.until), cadence: slots.cadence });

/** The reserved fire: every column empty without one. */
const reservedColumnsOf = (reserved: ScheduleRecord["reserved"]): Columns => ({
  reserved_slot_at: ms(reserved?.slotAt),
  reserved_execution_id: reserved?.executionId,
  reserved_tenant_id: reserved?.tenantId,
  reserved_is_held: reserved && bit(reserved.isHeld),
  reserved_is_given_up: reserved && bit(reserved.isGivenUp),
  reserved_skipped: reserved && JSON.stringify(reserved.skipped),
  reserved_uncounted: uncountedText(reserved?.uncounted),
});

/** The takeover and the lifted pause. */
const noteColumnsOf = ({ takeover, resumed }: ScheduleRecord): Columns => ({
  takeover_build_id: takeover?.from.buildId,
  takeover_build_sequence: takeover?.from.buildSequence,
  takeover_at: ms(takeover?.at),
  resumed_at: ms(resumed?.at),
  resumed_catches_up: resumed && bit(resumed.catchesUp),
});

/** The columns of a row, by name; `undefined` is stored as `NULL`. */
export const scheduleColumnsOf = ({
  record,
  token,
  claimedBy,
  claimedUntil,
}: ScheduleRow): Columns => ({
  application_name: record.application,
  schedule_name: record.schedule,
  tenant_id: record.tenantId,
  workflow: record.workflow,
  start_name: record.start,
  cadence_spec: record.cadence,
  cadence_since: ms(record.cadenceSince),
  time_zone: record.timeZone,
  calendar_spec: record.calendar,
  overlap_policy: record.overlapPolicy,
  is_enabled: bit(record.isEnabled),
  is_paused: bit(record.isPaused),
  pause_reason: record.pauseReason,
  ...nextColumnsOf(record),
  last_slot_at: ms(record.lastSlotAt),
  dropped_slot_at: ms(record.droppedSlotAt),
  last_fired_at: ms(record.lastFiredAt),
  active_execution_id: record.activeExecutionId,
  buffered_slot_at: ms(record.bufferedSlotAt),
  ...reservedColumnsOf(record.reserved),
  build_id: record.build?.buildId,
  build_sequence: record.build?.buildSequence,
  ...noteColumnsOf(record),
  claim_instance_id: claimedBy,
  claim_token: token,
  claim_until: ms(claimedUntil),
  erased_at: ms(record.erasedAt),
});
