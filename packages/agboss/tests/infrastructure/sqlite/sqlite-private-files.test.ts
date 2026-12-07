/**
 * #998 — on a real file system: the folder is 0700, the database and its -wal 0600; an existing file keeps its mode.
 * A worker thread (Stryker's) may not set the umask, so the 022 case runs in a child process on the built package;
 * the in-process cases hold under whatever the umask is (a mode no wider than the one asked for).
 */
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { outputOf } from "../../helpers/process.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openSqliteDatabase } from "../../../src/infrastructure/sqlite/sqlite-open.js";

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("openSqliteDatabase makes its files private", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sqlperm-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("a new folder is 0700, the new database and its -wal 0600", () => {
    const path = join(root, "a", "b", "app.sqlite");
    const database = openSqliteDatabase(path);
    database.exec("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1)");
    expect(existsSync(`${path}-wal`)).toBe(true);
    expect(mode(join(root, "a"))).toBe(0o700);
    expect(mode(join(root, "a", "b"))).toBe(0o700);
    expect(mode(path)).toBe(0o600);
    expect(mode(`${path}-wal`)).toBe(0o600);
    expect(mode(`${path}-shm`)).toBe(0o600);
    database.close();
  });

  it("a file that exists is left as it is", () => {
    const path = join(root, "mine.sqlite");
    writeFileSync(path, "");
    chmodSync(path, 0o644);
    openSqliteDatabase(path).close();
    expect(mode(path)).toBe(0o644);
  });

  it("under umask 022 (a child process, the built package) the folder is 0700, the database and its -wal 0600", async () => {
    const built = pathToFileURL(
      join(import.meta.dirname, "../../../dist/infrastructure/sqlite/sqlite-open.js"),
    ).href;
    const path = join(root, "child", "app.sqlite");
    const folder = join(root, "child");
    const script = [
      `import { statSync } from "node:fs";`,
      `import { openSqliteDatabase } from ${JSON.stringify(built)};`,
      `const database = openSqliteDatabase(${JSON.stringify(path)});`,
      `database.exec("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1)");`,
      `console.log(${JSON.stringify([folder, path, `${path}-wal`])}.map((p) => (statSync(p).mode & 0o777).toString(8)).join(","));`,
      `database.close();`,
    ].join("\n");
    const out = await outputOf("/bin/sh", [
      "-c",
      'umask 022 && exec "$0" --input-type=module -e "$1"',
      process.execPath,
      script,
    ]);
    expect(out.trim()).toBe("700,600,600");
  });
});
