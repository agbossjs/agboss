import { existsSync } from "node:fs";
import { systemClock } from "../infrastructure/clock.js";
import { ensureBaselineSchema } from "../infrastructure/sqlite/sqlite-baseline-schema.js";
import { openSqliteDatabase } from "../infrastructure/sqlite/sqlite-open.js";
import { checkedSchemaVersion } from "../infrastructure/sqlite/sqlite-schema-version.js";
import { hasPendingTurnMigration, migrateTurnDatabase } from "../turns/schema.js";
import { inspectedSqliteSchema } from "./sqlite-schema-report.js";
import type { StorageMigration, StorageMigrationOptions } from "./storage-driver.js";

/**
 * `agboss db migrate` on a SQLite file (#1617, ADR-0044): what the first start of this build does, the Turn tables included,
 * by hand and with the refusals of a migration before it. An in-memory database, or a file that is not there, has nothing to migrate: its schema is made at open.
 */
export async function migratedSqlite(
  path: unknown,
  { allowLiveLeases }: Pick<StorageMigrationOptions, "allowLiveLeases">,
): Promise<StorageMigration> {
  if (typeof path !== "string" || path === ":memory:" || !existsSync(path)) return { applied: [] };
  const { pending } = await inspectedSqliteSchema(path);
  const database = openSqliteDatabase(path);
  checkedSchemaVersion(database, { allowLiveLeases, now: systemClock.now() });
  try {
    ensureBaselineSchema(database);
    if (hasPendingTurnMigration(database)) migrateTurnDatabase(database);
  } finally {
    database.close();
  }
  return { applied: pending.map((step) => step.name) };
}
