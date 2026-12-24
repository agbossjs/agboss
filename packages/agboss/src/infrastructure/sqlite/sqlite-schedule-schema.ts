/**
 * The schedules and their fires on the application's SQLite file (#1615). Pure additions to the file a 0.1.3 build opens:
 * `CREATE … IF NOT EXISTS`, no stamp change, a build that does not know them never touches them.
 */
export const SCHEDULES_SCHEMA = `CREATE TABLE IF NOT EXISTS agboss_schedules (
  application_name TEXT NOT NULL, schedule_name TEXT NOT NULL, tenant_id TEXT NOT NULL,
  workflow TEXT NOT NULL, start_name TEXT NOT NULL, cadence_spec TEXT NOT NULL, time_zone TEXT NOT NULL, calendar_spec TEXT NOT NULL,
  cadence_since INTEGER,
  overlap_policy TEXT NOT NULL, is_enabled INTEGER NOT NULL, is_paused INTEGER NOT NULL, pause_reason TEXT,
  next_fire_at INTEGER, next_slot_at INTEGER, search_slot_at INTEGER, search_until INTEGER,
  passed_slot_at INTEGER, passed_until INTEGER, passed_cadence TEXT, passed_since INTEGER,
  last_slot_at INTEGER, dropped_slot_at INTEGER, last_fired_at INTEGER, active_execution_id TEXT, buffered_slot_at INTEGER,
  reserved_slot_at INTEGER, reserved_execution_id TEXT, reserved_tenant_id TEXT, reserved_is_held INTEGER,
  reserved_is_given_up INTEGER, reserved_skipped TEXT, reserved_uncounted TEXT,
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

/** The columns the firing of the schedules added to a table that was made without them; empty in the rows of before. */
export const SCHEDULES_ADDED: readonly (readonly [table: string, column: string, type: string])[] =
  [
    ["agboss_schedules", "cadence_since", "INTEGER"],
    ["agboss_schedules", "passed_since", "INTEGER"],
    ["agboss_schedules", "reserved_is_given_up", "INTEGER"],
    ["agboss_schedules", "reserved_uncounted", "TEXT"],
  ];
