/** #1609: the open roots of a thread are read from an index of theirs, without the text of any record. */
import { expect, it } from "vitest";
import { IS_OPEN_ROOT } from "../../src/turns/schema.js";
import { createSqliteTurnStore } from "../../src/turns/index.js";
import type { NewTurn } from "../../src/turns/index.js";
import { usd } from "../../src/units/index.js";

const turn = (threadId: string, runId: string, status: NewTurn["status"]): NewTurn => ({
  ...{ threadId, runId, status, tenantId: "default", workflow: "b" },
  ...{ task: "task", replyWith: "", stopReason: "", route: [], steps: [], costUsd: usd(0) },
  ...{ promptVersion: "p1", modelVersion: "m1", replayOf: null },
  ...{ configVersion: "1", configHash: null },
});

async function threadOf(statuses: readonly NewTurn["status"][]) {
  const store = createSqliteTurnStore(":memory:", () => new Date());
  const thread = await store.createThread({ workflow: "b", tenantId: "default" });
  for (const [at, status] of statuses.entries())
    await store.append(turn(thread, `r-${String(at)}`, status));
  return { store, thread };
}

it("finds them beside records whose texts are not readable, their own included", async () => {
  const { store, thread } = await threadOf(["answered", "paused", "failed", "running"]);
  store.onDatabase?.((db) => {
    db.exec("UPDATE terns SET steps = '{', route = '{', task = '{', replyWith = '{'");
  });

  await expect(async () => store.lastTurns("default", thread, 1)).rejects.toThrow();
  const roots = await store.findOpenRootsByThread("default", thread);

  expect(roots.map(({ runId }) => runId)).toEqual(["r-1", "r-3"]);
});

it("reads the thread's open records alone, by their index", async () => {
  const { store } = await threadOf([]);
  const plan = store.onDatabase?.((db) =>
    db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id FROM terns
         WHERE tenant_id = ? AND thread_id = ? AND ${IS_OPEN_ROOT} ORDER BY rowid`,
      )
      .all("default", "t")
      .map(({ detail }) => detail),
  );

  expect(plan).toEqual([
    "SEARCH terns USING INDEX terns_open_roots_idx (tenant_id=? AND thread_id=?)",
  ]);
});
