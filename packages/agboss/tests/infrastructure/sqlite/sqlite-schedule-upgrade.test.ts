/**
 * #1615: a file made by 0.1.3, or by a build that had the schedules' store and not their firing, is opened by two processes at
 * the same moment. Both open it, each column is added once, and the rows stay.
 */
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { SCHEDULES_ADDED } from "../../../src/infrastructure/sqlite/sqlite-schedule-schema.js";
import {
  SQLITE_SCHEMA_VERSION,
  stampOf,
} from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { startNode } from "../../helpers/process.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const SCRIPT = fileURLToPath(new URL("./concurrent-open-process.ts", import.meta.url));
const ROUNDS = 6;
const RELEASED_013 = 108;

const FENCE = "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES ('t-1', 'e-0')";
const SCHEDULE = `INSERT INTO agboss_schedules (application_name, schedule_name, tenant_id, workflow, start_name, cadence_spec,
  time_zone, calendar_spec, overlap_policy, is_enabled, is_paused, next_fire_at, next_slot_at, claim_token)
  VALUES ('app', 'nightly', 't-1', 'digest', 'start', 'every 60000 ms', 'UTC', 'none', 'Skip', 1, 0, 60000, 60000, 3)`;

/** What makes today's file one of the build, and what it holds. */
const BUILDS: readonly (readonly [string, readonly string[]])[] = [
  [
    "0.1.3",
    [
      "DROP TABLE agboss_schedules",
      "DROP TABLE agboss_schedule_fires",
      "DROP TABLE agboss_schedule_erased_tenants",
      "DROP TABLE root_execution_queue",
      "DROP INDEX agboss_tree_fences_lease_ended",
      "DROP INDEX execution_ids_fence_marks",
      "ALTER TABLE agboss_tree_fences DROP COLUMN lease_ended_at",
      "ALTER TABLE execution_ids DROP COLUMN ended_token",
      "ALTER TABLE execution_ids DROP COLUMN fence_collected",
      `UPDATE agboss_schema SET version = ${String(RELEASED_013)} WHERE id = 1`,
    ],
  ],
  [
    "the schedules' store alone",
    [
      ...SCHEDULES_ADDED.map(([table, column]) => `ALTER TABLE ${table} DROP COLUMN ${column}`),
      SCHEDULE,
    ],
  ],
];

function fileOf(statements: readonly string[]): string {
  const path = temporarySqlitePath();
  connectionTo(path).onDestroy();
  const old = new DatabaseSync(path);
  for (const statement of [...statements, FENCE]) old.exec(statement);
  old.close();
  return path;
}

/** Two processes that have loaded everything open the file at one moment; the last word of each. */
async function openedByTwo(path: string): Promise<readonly unknown[]> {
  const children = [1, 2].map(() => startNode(["--import", "tsx", SCRIPT, path]));
  onTestFinished(() => {
    for (const child of children) child.process.kill("SIGKILL");
  });
  await Promise.all(children.map((child) => child.waitFor((said) => said === "ready", 60_000)));
  for (const child of children) child.send("go");
  // its word, not its exit: a process that has said it and winds down for ever says nothing about the file
  return Promise.all(children.map((child) => child.waitFor((said) => said !== "ready", 60_000)));
}

describe("#1615: a file of an older build opened by two processes at once", () => {
  it.each(BUILDS)(
    "of %s: both open it, each column is there once and the rows stay",
    async (_name, statements) => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const path = fileOf(statements);
        const before = new DatabaseSync(path, { readOnly: true });
        const lacked = before.prepare("PRAGMA table_info(agboss_schedules)").all();
        before.close();
        expect(lacked.map(({ name }) => name)).not.toContain("cadence_since");

        expect(await openedByTwo(path)).toEqual(["opened", "opened"]);

        const now = new DatabaseSync(path, { readOnly: true });
        const names = now
          .prepare("PRAGMA table_info(agboss_schedules)")
          .all()
          .map(({ name }) => name);
        for (const [, column] of SCHEDULES_ADDED)
          expect(names.filter((name) => name === column)).toEqual([column]);
        expect(stampOf(now)).toBe(SQLITE_SCHEMA_VERSION);
        expect(now.prepare("SELECT root_execution_id AS id FROM agboss_tree_fences").all()).toEqual(
          [{ id: "e-0" }],
        );
        const rows = now.prepare("SELECT claim_token, cadence_since FROM agboss_schedules").all();
        expect(rows).toEqual(
          statements.includes(SCHEDULE) ? [{ claim_token: 3, cadence_since: null }] : [],
        );
        now.close();
      }
    },
    240_000,
  );
});
