/** #1849: a real `agboss mcp-cli --read-only` server changes no database, and one that may write does as it always did. */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { endServers, serverOn, soundProject } from "./live-server.js";

afterEach(endServers);

const STORAGE = `
@DatabaseStorage({
  name: "pay-storage",
  driver: SqliteDriver({ path: new URL("./data/pay.db", import.meta.url).pathname }),
  auditLogTtl: days(1),
  ledgerEntriesTtl: days(1),
})
class PayStorage {}

`;

/** The sound project on a SQLite file of its own that is not there yet. */
function projectOnFile(): { readonly root: string; readonly database: string } {
  const { root, file, sound } = soundProject();
  const at = sound.lastIndexOf("@Application(");
  const declared = sound
    .slice(at)
    .replace("@Application({", "@Application({\n  storage: PayStorage,");
  writeFileSync(
    file,
    `import { DatabaseStorage, SqliteDriver } from "@agboss/core";\n${sound.slice(0, at)}${STORAGE}${declared}`,
  );
  return { root, database: join(root, "data/pay.db") };
}

describe("a --read-only server and the database", () => {
  it("refuses a call on a file that is not there and makes none; db status answers", async () => {
    const { root, database } = projectOnFile();
    const server = serverOn(root, ["--read-only"]);

    const listed = await server.call(1, "agboss_executions_list");
    const status = await server.call(2, "agboss_db_status");

    expect(listed).toMatchObject({
      ok: false,
      error: { code: "db.schema-missing", nextCommand: "agboss db status --json" },
    });
    expect(status).toMatchObject({ ok: true, result: { rollout: "uninitialized" } });
    expect(existsSync(join(root, "data"))).toBe(false);
    expect(existsSync(database)).toBe(false);
  }, 120_000);

  it("a server that may write opens the file as the application does, and a read-only one then reads it", async () => {
    const { root, database } = projectOnFile();

    const made = await serverOn(root).call(1, "agboss_executions_list");
    const read = await serverOn(root, ["--read-only"]).call(1, "agboss_executions_list");

    expect(made).toMatchObject({ ok: true });
    expect(existsSync(database)).toBe(true);
    expect(read).toMatchObject({ ok: true });
    expect(read.result).toEqual(made.result);
  }, 120_000);

  it("makes no state of the CLI's own for an application in memory: the stores are empty", async () => {
    const { root } = soundProject();

    const listed = await serverOn(root, ["--read-only"]).call(1, "agboss_executions_list");

    expect(listed).toMatchObject({ ok: true, result: { items: [] } });
    expect(existsSync(join(root, ".agboss/cli.sqlite"))).toBe(false);
  }, 120_000);
});
