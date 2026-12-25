/**
 * #1689 (re-review): the file's version is written in one place and its migration steps in another. Two branches that each add
 * a step both raise the version to the same number, and git merges that line without a conflict: one step would then share
 * the other's version, or the newest be no step at all — a file is never migrated through it, and an older build opens it.
 */
import { expect, it } from "vitest";
import { openSqliteDatabase } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import {
  MIGRATED_FROM,
  SQLITE_SCHEMA_VERSION,
} from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { inspectedSqliteSchema } from "../../../src/storage/sqlite-schema-report.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

it("the version of the file is the version of the last migration step, and every version since the baseline is one step's", async () => {
  const path = temporarySqlitePath();
  connectionTo(path).onDestroy();
  const oldest = openSqliteDatabase(path);
  oldest.prepare("UPDATE agboss_schema SET version = ? WHERE id = 1").run(MIGRATED_FROM);
  oldest.close();

  const { pending, expectedVersion } = await inspectedSqliteSchema(path);

  const versions = pending.map(({ version }) => version);
  // 118 is live-fork-source (#1621); tree-fences-undos (#1341) uses 119.
  expect(versions).toEqual([108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119]);
  expect(versions.at(-1)).toBe(SQLITE_SCHEMA_VERSION);
  expect(expectedVersion).toBe(SQLITE_SCHEMA_VERSION);
  // the step that lays the marks and the index of the sweeps of ended trees is one of them
  expect(pending.map(({ name }) => name)).toContain("tree-ends-fence-gc");
});
