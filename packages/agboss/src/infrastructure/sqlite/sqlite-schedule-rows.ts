import type { SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { parsedStoredJson, readStoredRow } from "../../core/stored-json.js";
import { ScheduleOverlapPolicy } from "../../schedules/schedule-policies.js";
import type { ScheduleRow } from "../schedule-row.js";
import type { ScheduleBuild, ScheduleRecord, SkippedSlotCounts } from "../schedule-store-types.js";

/**
 * The schedules and their fires on the application's SQLite file (#1615). Pure additions to the file a 0.1.3 build opens:
 * `CREATE … IF NOT EXISTS`, no stamp change, a build that does not know them never touches them.
 */
export const SCHEDULES_SCHEMA = `CREATE TABLE IF NOT EXISTS agboss_schedules (
  application_name TEXT NOT NULL, schedule_name TEXT NOT NULL, tenant_id TEXT NOT NULL,
  workflow TEXT NOT NULL, start_name TEXT NOT NULL, cadence_spec TEXT NOT NULL, time_zone TEXT NOT NULL, calendar_spec TEXT NOT NULL,
  overlap_policy TEXT NOT NULL, is_enabled INTEGER NOT NULL, is_paused INTEGER NOT NULL, pause_reason TEXT,
  next_fire_at INTEGER, next_slot_at INTEGER, search_slot_at INTEGER, search_until INTEGER, passed_slot_at INTEGER,
  last_slot_at INTEGER, dropped_slot_at INTEGER, last_fired_at INTEGER, active_execution_id TEXT, buffered_slot_at INTEGER,
  reserved_slot_at INTEGER, reserved_execution_id TEXT, reserved_tenant_id TEXT, reserved_is_held INTEGER, reserved_is_given_up INTEGER,
  reserved_skipped TEXT,
  build_id TEXT, build_sequence INTEGER,
  takeover_build_id TEXT, takeover_build_sequence INTEGER, takeover_at INTEGER,
  resumed_at INTEGER, resumed_catches_up INTEGER,
  claim_instance_id TEXT, claim_token INTEGER NOT NULL, claim_until INTEGER, erased_at INTEGER,
  PRIMARY KEY (application_name, schedule_name));
CREATE INDEX IF NOT EXISTS agboss_schedules_tenant ON agboss_schedules (tenant_id);
CREATE TABLE IF NOT EXISTS agboss_schedule_fires (
  application_name TEXT NOT NULL, schedule_name TEXT NOT NULL, slot_at INTEGER NOT NULL,
  tenant_id TEXT NOT NULL, execution_id TEXT NOT NULL, fired_at INTEGER NOT NULL,
  PRIMARY KEY (application_name, schedule_name, slot_at));
CREATE INDEX IF NOT EXISTS agboss_schedule_fires_tree ON agboss_schedule_fires (tenant_id, execution_id);
CREATE TABLE IF NOT EXISTS agboss_schedule_erased_tenants (
  tenant_id TEXT PRIMARY KEY, erased_at INTEGER NOT NULL);`;

const instant = z
  .number()
  .nullable()
  .transform((ms) => (ms === null ? undefined : new Date(ms)));
const text = z
  .string()
  .nullable()
  .transform((value) => value ?? undefined);
const flag = z.number().transform((value) => value === 1);

const StoredSchedule = z.object({
  application_name: z.string(),
  schedule_name: z.string(),
  tenant_id: z.string(),
  workflow: z.string(),
  start_name: z.string(),
  cadence_spec: z.string(),
  time_zone: z.string(),
  calendar_spec: z.string(),
  overlap_policy: z.enum(ScheduleOverlapPolicy),
  is_enabled: flag,
  is_paused: flag,
  pause_reason: text,
  next_fire_at: instant,
  next_slot_at: instant,
  search_slot_at: instant,
  search_until: instant,
  passed_slot_at: instant,
  last_slot_at: instant,
  dropped_slot_at: instant,
  last_fired_at: instant,
  active_execution_id: text,
  buffered_slot_at: instant,
  reserved_slot_at: instant,
  reserved_execution_id: text,
  reserved_tenant_id: text,
  reserved_is_held: z.number().nullable(),
  reserved_is_given_up: z.number().nullable(),
  reserved_skipped: text,
  build_id: text,
  build_sequence: z.number().nullable(),
  takeover_build_id: text,
  takeover_build_sequence: z.number().nullable(),
  takeover_at: instant,
  resumed_at: instant,
  resumed_catches_up: z.number().nullable(),
  claim_instance_id: text,
  claim_token: z.number(),
  claim_until: instant,
  erased_at: instant,
});

const buildOf = (
  buildId: string | undefined,
  sequence: number | null,
): ScheduleBuild | undefined =>
  buildId === undefined || sequence === null ? undefined : { buildId, buildSequence: sequence };

/** The takeover and the lifted pause of a row: each is there whole or not at all. */
function notesOf(
  row: z.output<typeof StoredSchedule>,
): Pick<ScheduleRecord, "takeover" | "resumed"> {
  const from = buildOf(row.takeover_build_id, row.takeover_build_sequence);
  const { takeover_at: takenAt, resumed_at: resumedAt } = row;
  return {
    takeover: from === undefined || takenAt === undefined ? undefined : { from, at: takenAt },
    resumed:
      resumedAt === undefined
        ? undefined
        : { at: resumedAt, catchesUp: row.resumed_catches_up === 1 },
  };
}

/** The slots the reservation counts; none for a column that is empty. */
const skippedOf = (row: z.output<typeof StoredSchedule>): SkippedSlotCounts =>
  parsedStoredJson({
    what: "schedule",
    text: row.reserved_skipped ?? "{}",
    schema: z.record(z.string(), z.number()),
    ids: { schedule: row.schedule_name },
  });

/** Where the row goes on, and the fire it reserved. */
function openOf(
  row: z.output<typeof StoredSchedule>,
): Pick<ScheduleRecord, "nextFireAt" | "nextSlotAt" | "search" | "reserved"> {
  const { search_slot_at: from, search_until: until } = row;
  const { reserved_slot_at: slotAt, reserved_execution_id: executionId } = row;
  return {
    nextFireAt: row.next_fire_at,
    nextSlotAt: row.next_slot_at,
    search: from === undefined || until === undefined ? undefined : { slotAt: from, until },
    reserved:
      slotAt === undefined || executionId === undefined
        ? undefined
        : {
            ...{ slotAt, executionId, isHeld: row.reserved_is_held === 1 },
            isGivenUp: row.reserved_is_given_up === 1,
            tenantId: row.reserved_tenant_id ?? row.tenant_id,
            skipped: skippedOf(row),
          },
  };
}

/** A row of `agboss_schedules` as the row the transitions move. */
export function scheduleRowOf(stored: unknown): ScheduleRow {
  const row = readStoredRow({ what: "schedule", row: stored, schema: StoredSchedule });
  return {
    token: row.claim_token,
    claimedBy: row.claim_instance_id,
    claimedUntil: row.claim_until,
    record: {
      application: row.application_name,
      schedule: row.schedule_name,
      tenantId: row.tenant_id,
      workflow: row.workflow,
      start: row.start_name,
      cadence: row.cadence_spec,
      timeZone: row.time_zone,
      calendar: row.calendar_spec,
      overlapPolicy: row.overlap_policy,
      isEnabled: row.is_enabled,
      isPaused: row.is_paused,
      pauseReason: row.pause_reason,
      ...openOf(row),
      passedSlotAt: row.passed_slot_at,
      lastSlotAt: row.last_slot_at,
      droppedSlotAt: row.dropped_slot_at,
      lastFiredAt: row.last_fired_at,
      activeExecutionId: row.active_execution_id,
      bufferedSlotAt: row.buffered_slot_at,
      build: buildOf(row.build_id, row.build_sequence),
      ...notesOf(row),
      erasedAt: row.erased_at,
    },
  };
}

const ms = (at: Date | undefined): number | undefined => at?.getTime();
const bit = (value: boolean): number => (value ? 1 : 0);

/** The columns of a row, by name; `undefined` is stored as `NULL`. */
export const scheduleColumnsOf = ({
  record,
  token,
  claimedBy,
  claimedUntil,
}: ScheduleRow): Readonly<Record<string, SQLInputValue | undefined>> => ({
  application_name: record.application,
  schedule_name: record.schedule,
  tenant_id: record.tenantId,
  workflow: record.workflow,
  start_name: record.start,
  cadence_spec: record.cadence,
  time_zone: record.timeZone,
  calendar_spec: record.calendar,
  overlap_policy: record.overlapPolicy,
  is_enabled: bit(record.isEnabled),
  is_paused: bit(record.isPaused),
  pause_reason: record.pauseReason,
  next_fire_at: ms(record.nextFireAt),
  next_slot_at: ms(record.nextSlotAt),
  search_slot_at: ms(record.search?.slotAt),
  search_until: ms(record.search?.until),
  passed_slot_at: ms(record.passedSlotAt),
  last_slot_at: ms(record.lastSlotAt),
  dropped_slot_at: ms(record.droppedSlotAt),
  last_fired_at: ms(record.lastFiredAt),
  active_execution_id: record.activeExecutionId,
  buffered_slot_at: ms(record.bufferedSlotAt),
  reserved_slot_at: ms(record.reserved?.slotAt),
  reserved_execution_id: record.reserved?.executionId,
  reserved_tenant_id: record.reserved?.tenantId,
  reserved_is_held: record.reserved && bit(record.reserved.isHeld),
  reserved_is_given_up: record.reserved && bit(record.reserved.isGivenUp),
  reserved_skipped: record.reserved && JSON.stringify(record.reserved.skipped),
  build_id: record.build?.buildId,
  build_sequence: record.build?.buildSequence,
  takeover_build_id: record.takeover?.from.buildId,
  takeover_build_sequence: record.takeover?.from.buildSequence,
  takeover_at: ms(record.takeover?.at),
  resumed_at: ms(record.resumed?.at),
  resumed_catches_up: record.resumed === undefined ? undefined : bit(record.resumed.catchesUp),
  claim_instance_id: claimedBy,
  claim_token: token,
  claim_until: ms(claimedUntil),
  erased_at: ms(record.erasedAt),
});
