/**
 * #1576: the index's reader connection opens while another connection — another process's writer,
 * as two vitest workers of one project are — holds the file's write lock. Before, its open (the FTS5
 * probe, then the schema) ran with SQLite's busy timeout 0 and refused at once with "database is
 * locked"; now the lock is waited for on the event loop and the open goes on once it is released,
 * one open per instance however many calls wait for it.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteFtsRagSource } from "../../src/rag/sqlite-fts.js";
import { retrieve } from "./access.js";

const signal = new AbortController().signal;
const asDefault = { tenantId: "default", scopeId: "default", signal };
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const holders: DatabaseSync[] = [];
const sources: SqliteFtsRagSource[] = [];
afterEach(() => {
  for (const holder of holders.splice(0)) if (holder.isOpen) holder.close();
  for (const source of sources.splice(0)) source.onDestroy();
});

/** A folder of one note, its index file held by another connection inside an exclusive transaction. */
async function lockedIndex(): Promise<{ source: SqliteFtsRagSource; holder: DatabaseSync }> {
  const folder = await mkdtemp(join(tmpdir(), "fts-lock-"));
  await writeFile(join(folder, "frost.md"), "# Frost\n\nNimbus predicts frost on Tuesday.");
  const path = join(folder, "fts.sqlite");
  const holder = new DatabaseSync(path);
  holder.exec("CREATE TABLE IF NOT EXISTS other_writer (x)");
  holder.exec("BEGIN EXCLUSIVE");
  holder.exec("INSERT INTO other_writer VALUES (1)");
  holders.push(holder);
  const source = new SqliteFtsRagSource({ directory: folder, path });
  sources.push(source);
  return { source, holder };
}

describe("#1576: the FTS reader waits for another connection's write lock", () => {
  it("a first retrieval while the file is locked waits for the lock and then answers", async () => {
    const { source, holder } = await lockedIndex();

    const answer = retrieve(source, "frost", { topK: 3, ...asDefault });
    let settled = false;
    void answer.then(
      () => (settled = true),
      () => (settled = true),
    );
    for (let i = 0; i < 5; i++) await turn();

    // still waiting: neither refused nor answered while the other connection holds the lock
    expect(settled).toBe(false);
    holder.exec("COMMIT");

    const { results } = await answer;
    expect(results.map((hit) => hit.source)).toEqual(["frost.md"]);
  });

  it("calls that wait at once share one open, and every one of them is answered", async () => {
    const { source, holder } = await lockedIndex();

    const waiting = Promise.all([
      source.fingerprint(),
      source.fingerprint(),
      retrieve(source, "frost", { topK: 3, ...asDefault }),
    ]);
    for (let i = 0; i < 5; i++) await turn();
    holder.exec("COMMIT");
    const [first, second, { results }] = await waiting;

    expect(first).toBe(second);
    expect(results).toHaveLength(1);
  });

  it("a failed open leaves nothing behind: the next call opens again", async () => {
    const { source, holder } = await lockedIndex();
    // a later schema version than this source knows: the open is refused, not retried
    holder.exec("PRAGMA user_version = 999");
    holder.exec("COMMIT");

    await expect(source.fingerprint()).rejects.toThrow(/version 999/);
    await expect(source.fingerprint()).rejects.toThrow(/version 999/);
  });
});
