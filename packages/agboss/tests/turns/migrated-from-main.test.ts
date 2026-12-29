/** #1665: a migration that a build already applied never moves — a file it left behind gets the later ones, each once. */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { openTurnDatabase } from "../../src/turns/schema.js";

const LATER = ["is_canary", "unavailable_profiles"];
const RUNNING_ROOTS = "terns_running_roots_idx";
const OPEN_ROOTS = "terns_open_roots_idx";

const columnsOf = (db: DatabaseSync): unknown[] =>
  db
    .prepare("PRAGMA table_info(agboss_build_instances)")
    .all()
    .map(({ name }) => name);

const versionOf = (db: DatabaseSync) => db.prepare("PRAGMA user_version").get()?.user_version;

const hasIndex = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) !==
  undefined;

it("a file with the five migrations up to #786's index gets the canaries' columns and the open roots' index when this build opens it", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "turns-")), "main.sqlite");
  const main = openTurnDatabase(path);
  for (const column of LATER) main.exec(`ALTER TABLE agboss_build_instances DROP COLUMN ${column}`);
  main.exec(`DROP INDEX ${OPEN_ROOTS}`);
  main.exec("PRAGMA user_version = 5");
  expect(hasIndex(main, RUNNING_ROOTS)).toBe(true);
  expect(columnsOf(main)).not.toEqual(expect.arrayContaining(LATER));
  main.close();

  const opened = openTurnDatabase(path);

  expect(columnsOf(opened)).toEqual(expect.arrayContaining(LATER));
  expect(hasIndex(opened, OPEN_ROOTS)).toBe(true);
  expect(versionOf(opened)).toBe(7);
  opened.close();
  const again = openTurnDatabase(path);
  expect(versionOf(again)).toBe(7);
  again.close();
});
