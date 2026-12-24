import type { DatabaseSync } from "node:sqlite";
import type { ScheduleRow } from "../schedule-row.js";
import type { FiredSlot, ScheduleTables } from "../schedule-steps.js";
import type { ScheduleEvaluation, ScheduleKey } from "../schedule-store-types.js";
import { isErased } from "./sqlite-root-queue-save.js";
import { scheduleColumnsOf } from "./sqlite-schedule-columns.js";
import { scheduleRowOf } from "./sqlite-schedule-rows.js";

/** The statements on the schedules, their fires and the erased tenants of a SQLite file (#1615). */

/**
 * Writes the row's columns, those this build knows; call it in the transaction that read it. A column a newer build added
 * keeps its value: `INSERT OR REPLACE` would put its default there.
 */
export function savedSchedule(database: DatabaseSync, row: ScheduleRow): void {
  const columns = scheduleColumnsOf(row);
  const names = Object.keys(columns);
  database
    .prepare(
      `INSERT INTO agboss_schedules (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})
       ON CONFLICT (application_name, schedule_name) DO UPDATE SET ${names.map((name) => `${name} = excluded.${name}`).join(", ")}`,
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

/** What the ledger says of a slot; `undefined` = the slot never fired. */
function firedSlotAt(
  database: DatabaseSync,
  { application, schedule }: ScheduleKey,
  slotAt: Date,
): FiredSlot | undefined {
  const row = database
    .prepare(
      "SELECT tenant_id, execution_id FROM agboss_schedule_fires WHERE application_name = ? AND schedule_name = ? AND slot_at = ?",
    )
    .get(application, schedule, slotAt.getTime());
  return row === undefined
    ? undefined
    : { tenantId: String(row.tenant_id), executionId: String(row.execution_id) };
}

/** Writes a slot's fire in the ledger; the first of a slot stays. */
function savedFire(
  database: DatabaseSync,
  { application, schedule }: ScheduleKey,
  tenantId: string,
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
  firedAt: (key, slotAt) => firedSlotAt(database, key, slotAt),
  saveFire: (key, tenantId, fired) => {
    savedFire(database, key, tenantId, fired);
  },
  isErasedTenant: (tenantId) =>
    database
      .prepare("SELECT 1 FROM agboss_schedule_erased_tenants WHERE tenant_id = ?")
      .get(tenantId) !== undefined,
  isErasedTree: (tenantId, executionId) => isErased(database, { tenantId, executionId }),
});
