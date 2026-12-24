import type { DatabaseSync } from "node:sqlite";
import type { ScheduleRow } from "../schedule-row.js";
import type { ScheduleTables } from "../schedule-steps.js";
import type { ScheduleEvaluation, ScheduleKey } from "../schedule-store-types.js";
import { scheduleColumnsOf, scheduleRowOf } from "./sqlite-schedule-rows.js";

/** The statements on the schedules, their fires and the erased tenants of a SQLite file (#1615). */

/** Writes the row whole; call it in the transaction that read it. */
export function savedSchedule(database: DatabaseSync, row: ScheduleRow): void {
  const columns = scheduleColumnsOf(row);
  const names = Object.keys(columns);
  database
    .prepare(
      `INSERT OR REPLACE INTO agboss_schedules (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    )
    .run(...Object.values(columns).map((value) => value ?? null));
}

/** The application's rows, by name. */
const scheduleRowsOf = (database: DatabaseSync, application: string): readonly ScheduleRow[] =>
  database
    .prepare("SELECT * FROM agboss_schedules WHERE application_name = ? ORDER BY schedule_name")
    .all(application)
    .map(scheduleRowOf);

/** One schedule's row. */
function scheduleRowAt(
  database: DatabaseSync,
  { application, schedule }: ScheduleKey,
): ScheduleRow | undefined {
  const row = database
    .prepare("SELECT * FROM agboss_schedules WHERE application_name = ? AND schedule_name = ?")
    .get(application, schedule);
  return row === undefined ? undefined : scheduleRowOf(row);
}

/** The execution the ledger names for a slot; `undefined` = the slot never fired. */
function firedExecutionOf(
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
function savedFire(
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

/** Marks a tenant erased; the first erasure's instant stays. */
export function savedErasedTenant(database: DatabaseSync, tenantId: string, at: Date): void {
  database
    .prepare(
      "INSERT INTO agboss_schedule_erased_tenants (tenant_id, erased_at) VALUES (?, ?) ON CONFLICT (tenant_id) DO NOTHING",
    )
    .run(tenantId, at.getTime());
}

/** The tables of a file, as the steps read and write them. */
export const scheduleTablesOn = (database: DatabaseSync): ScheduleTables => ({
  rowsOf: (application) => scheduleRowsOf(database, application),
  rowAt: (key) => scheduleRowAt(database, key),
  save: (row) => {
    savedSchedule(database, row);
  },
  firedExecutionOf: (key, slotAt) => firedExecutionOf(database, key, slotAt),
  saveFire: (record, fired) => {
    savedFire(database, record, fired);
  },
  isErasedTenant: (tenantId) =>
    database
      .prepare("SELECT 1 FROM agboss_schedule_erased_tenants WHERE tenant_id = ?")
      .get(tenantId) !== undefined,
});
