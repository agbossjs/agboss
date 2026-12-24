import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { readStoredRow } from "../../core/stored-json.js";
import { ScheduleOverlapPolicy } from "../../schedules/schedule-policies.js";
import type { ScheduleRow } from "../schedule-row.js";
import type { ScheduleEvaluation, ScheduleKey } from "../schedule-store-types.js";

/**
 * The schedules and their fires on the application's SQLite file (#1615). Pure additions to the file a 0.1.3 build opens:
 * `CREATE … IF NOT EXISTS`, no stamp change, a build that does not know them never touches them.
 */
export const SCHEDULES_SCHEMA = `CREATE TABLE IF NOT EXISTS agboss_schedules (
  application_name TEXT NOT NULL, schedule_name TEXT NOT NULL, tenant_id TEXT NOT NULL,
  workflow TEXT NOT NULL, start_name TEXT NOT NULL, cadence_spec TEXT NOT NULL, time_zone TEXT NOT NULL,
  overlap_policy TEXT NOT NULL, is_enabled INTEGER NOT NULL, is_paused INTEGER NOT NULL, pause_reason TEXT,
  next_fire_at INTEGER, last_slot_at INTEGER, last_fired_at INTEGER, active_execution_id TEXT,
  buffered_slot_at INTEGER, reserved_slot_at INTEGER, reserved_execution_id TEXT,
  build_id TEXT, build_sequence INTEGER,
  claim_instance_id TEXT, claim_token INTEGER NOT NULL, claim_until INTEGER, erased_at INTEGER,
  PRIMARY KEY (application_name, schedule_name));
CREATE INDEX IF NOT EXISTS agboss_schedules_tenant ON agboss_schedules (tenant_id);
CREATE TABLE IF NOT EXISTS agboss_schedule_fires (
  application_name TEXT NOT NULL, schedule_name TEXT NOT NULL, slot_at INTEGER NOT NULL,
  tenant_id TEXT NOT NULL, execution_id TEXT NOT NULL, fired_at INTEGER NOT NULL,
  PRIMARY KEY (application_name, schedule_name, slot_at));
CREATE INDEX IF NOT EXISTS agboss_schedule_fires_tree ON agboss_schedule_fires (tenant_id, execution_id);`;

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
  overlap_policy: z.enum(ScheduleOverlapPolicy),
  is_enabled: flag,
  is_paused: flag,
  pause_reason: text,
  next_fire_at: instant,
  last_slot_at: instant,
  last_fired_at: instant,
  active_execution_id: text,
  buffered_slot_at: instant,
  reserved_slot_at: instant,
  reserved_execution_id: text,
  build_id: text,
  build_sequence: z.number().nullable(),
  claim_instance_id: text,
  claim_token: z.number(),
  claim_until: instant,
  erased_at: instant,
});

/** A row of `agboss_schedules` as the row the transitions move. */
export function scheduleRowOf(stored: unknown): ScheduleRow {
  const row = readStoredRow({ what: "schedule", row: stored, schema: StoredSchedule });
  const { reserved_slot_at: slotAt, reserved_execution_id: executionId } = row;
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
      overlapPolicy: row.overlap_policy,
      isEnabled: row.is_enabled,
      isPaused: row.is_paused,
      pauseReason: row.pause_reason,
      nextFireAt: row.next_fire_at,
      lastSlotAt: row.last_slot_at,
      lastFiredAt: row.last_fired_at,
      activeExecutionId: row.active_execution_id,
      bufferedSlotAt: row.buffered_slot_at,
      reserved:
        slotAt === undefined || executionId === undefined ? undefined : { slotAt, executionId },
      build:
        row.build_id === undefined || row.build_sequence === null
          ? undefined
          : { buildId: row.build_id, buildSequence: row.build_sequence },
      erasedAt: row.erased_at,
    },
  };
}

const ms = (at: Date | undefined): number | undefined => at?.getTime();
const bit = (value: boolean): number => (value ? 1 : 0);

/** The columns of a row, by name; `undefined` is stored as `NULL`. */
const columnsOf = ({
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
  overlap_policy: record.overlapPolicy,
  is_enabled: bit(record.isEnabled),
  is_paused: bit(record.isPaused),
  pause_reason: record.pauseReason,
  next_fire_at: ms(record.nextFireAt),
  last_slot_at: ms(record.lastSlotAt),
  last_fired_at: ms(record.lastFiredAt),
  active_execution_id: record.activeExecutionId,
  buffered_slot_at: ms(record.bufferedSlotAt),
  reserved_slot_at: ms(record.reserved?.slotAt),
  reserved_execution_id: record.reserved?.executionId,
  build_id: record.build?.buildId,
  build_sequence: record.build?.buildSequence,
  claim_instance_id: claimedBy,
  claim_token: token,
  claim_until: ms(claimedUntil),
  erased_at: ms(record.erasedAt),
});

/** Writes the row whole; call it in the transaction that read it. */
export function savedSchedule(database: DatabaseSync, row: ScheduleRow): void {
  const columns = columnsOf(row);
  const names = Object.keys(columns);
  database
    .prepare(
      `INSERT OR REPLACE INTO agboss_schedules (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    )
    .run(...Object.values(columns).map((value) => value ?? null));
}

/** The application's rows, by name. */
export const scheduleRowsOf = (
  database: DatabaseSync,
  application: string,
): readonly ScheduleRow[] =>
  database
    .prepare("SELECT * FROM agboss_schedules WHERE application_name = ? ORDER BY schedule_name")
    .all(application)
    .map(scheduleRowOf);

/** One schedule's row. */
export function scheduleRowAt(
  database: DatabaseSync,
  { application, schedule }: ScheduleKey,
): ScheduleRow | undefined {
  const row = database
    .prepare("SELECT * FROM agboss_schedules WHERE application_name = ? AND schedule_name = ?")
    .get(application, schedule);
  return row === undefined ? undefined : scheduleRowOf(row);
}

/** The execution the ledger names for a slot; `undefined` = the slot never fired. */
export function firedExecutionOf(
  database: DatabaseSync,
  { application, schedule }: ScheduleKey,
  slotAt: Date,
): string | undefined {
  const row = database
    .prepare(
      "SELECT execution_id FROM agboss_schedule_fires WHERE application_name = ? AND schedule_name = ? AND slot_at = ?",
    )
    .get(application, schedule, slotAt.getTime());
  return row === undefined ? undefined : String(row.execution_id);
}

/** Writes a slot's fire in the ledger; the first of a slot stays. */
export function savedFire(
  database: DatabaseSync,
  { application, schedule, tenantId }: ScheduleRow["record"],
  fired: NonNullable<ScheduleEvaluation["fired"]>,
): void {
  database
    .prepare(
      `INSERT INTO agboss_schedule_fires (application_name, schedule_name, slot_at, tenant_id, execution_id, fired_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (application_name, schedule_name, slot_at) DO NOTHING`,
    )
    .run(
      application,
      schedule,
      fired.slotAt.getTime(),
      tenantId,
      fired.executionId,
      fired.firedAt.getTime(),
    );
}
