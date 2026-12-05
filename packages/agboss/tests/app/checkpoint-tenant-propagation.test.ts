/**
 * #1471, Decision 141 — a checkpoint config's tenant and tree root are never lost on the way: the marker of a launched
 * child and the out-of-order mark of a child thread are the run's own rows (a tenant's erasure takes them, the
 * tree's erasure reaches them), a `put` returns the config with both, and a tenant that is present and invalid fails closed.
 */
import type { RunnableConfig } from "@langchain/core/runnables";
import { BaseCheckpointSaver, emptyCheckpoint } from "@langchain/langgraph";
import { describe, expect, it } from "vitest";
import { OUT_OF_ORDER, threadOf } from "../../src/app/checkpoint-keys.js";
import { OrderedCheckpointSaver } from "../../src/app/leased-checkpointer.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryCheckpointSaver } from "../../src/infrastructure/in-memory-checkpoint-saver.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { markerConfigOf, saveChildMarker } from "../../src/flow/runtime/child-thread.js";
import { connectionTo, temporarySqlitePath } from "../infrastructure/contracts/store-kinds.js";

const child = (tenantId: string): RunnableConfig => ({
  configurable: {
    thread_id: "r-1/child/c-1",
    checkpoint_ns: "",
    root_execution_id: "r-1",
    tenant_id: tenantId,
  },
});

const put = (saver: BaseCheckpointSaver, config: RunnableConfig, id: string, step: number) =>
  saver.put(
    config,
    { ...emptyCheckpoint(), id, channel_values: { step }, channel_versions: { step } },
    { source: "loop", step, parents: {} },
    {},
  );

describe("#1471, D141: the marker of a launched child", () => {
  it("is tagged with the tenant and the root of the launching task, and a Tenant erasure takes it", async () => {
    const connection = connectionTo(temporarySqlitePath());
    const saver = new SqliteCheckpointSaver(connection);
    const launching: RunnableConfig = {
      configurable: {
        thread_id: "r-1",
        checkpoint_ns: "task:1",
        root_execution_id: "r-1",
        tenant_id: "t-a",
      },
    };
    const at = markerConfigOf(launching);
    expect(at?.configurable).toStrictEqual(launching.configurable);
    if (at === undefined) throw new Error("no marker config");
    await saveChildMarker(saver, at, {
      child: {
        executionId: "c-1",
        parentExecutionId: "r-1",
        rootExecutionId: "r-1",
        inheritedUsage: 0,
      },
      childThread: "r-1/child/c-1",
    });
    const rows = (): unknown[] =>
      connection.database.prepare("SELECT tenant_id, root_id FROM checkpoints").all();
    expect(rows()).toEqual([{ tenant_id: "t-a", root_id: "r-1" }]);
    await saver.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "t-a" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    expect(rows()).toEqual([]);
  });

  it("a launching config without a tenant names none, and one that is no text is refused", () => {
    expect(
      markerConfigOf({ configurable: { thread_id: "r-1", checkpoint_ns: "n" } })?.configurable,
    ).toStrictEqual({ thread_id: "r-1", checkpoint_ns: "n" });
    expect(() =>
      markerConfigOf({ configurable: { thread_id: "r-1", checkpoint_ns: "n", tenant_id: 7 } }),
    ).toThrow(/tenant_id/);
  });
});

describe("#1471, D141: the out-of-order mark of a child thread", () => {
  it("carries the tree's root, the key a tree, owner or thread erasure selects it by", async () => {
    const connection = connectionTo(temporarySqlitePath());
    const saver = new SqliteCheckpointSaver(connection);
    const ordered = new OrderedCheckpointSaver(saver);
    await put(ordered, child("t-a"), "b-1", 0);
    await put(ordered, child("t-a"), "a-1", 1);
    const marks = connection.database
      .prepare("SELECT tenant_id, root_id, thread_id FROM checkpoints WHERE checkpoint_ns = ?")
      .all(OUT_OF_ORDER);
    expect(marks).toEqual([{ tenant_id: "t-a", root_id: "r-1", thread_id: "r-1/child/c-1" }]);
  });

  it("threadOf copies the tenant and the root, and nothing else of the config", () => {
    expect(threadOf(child("t-a"), OUT_OF_ORDER)).toStrictEqual({
      configurable: {
        thread_id: "r-1/child/c-1",
        checkpoint_ns: OUT_OF_ORDER,
        tenant_id: "t-a",
        root_execution_id: "r-1",
      },
    });
  });
});

describe.each([
  ["SQLite", () => new SqliteCheckpointSaver(connectionTo(temporarySqlitePath()))],
  ["in-memory", () => new InMemoryCheckpointSaver()],
] as const)("#1471, D141: a put on %s", (_name, saverOf) => {
  it("returns the config with the tenant and the root it was given", async () => {
    const returned = await put(saverOf(), child("t-a"), "c-1", 0);
    expect(returned.configurable).toMatchObject({
      thread_id: "r-1/child/c-1",
      checkpoint_id: "c-1",
      tenant_id: "t-a",
      root_execution_id: "r-1",
    });
  });

  it("adds neither when the config named none", async () => {
    const returned = await put(saverOf(), { configurable: { thread_id: "r-9" } }, "c-1", 0);
    expect(Object.keys(returned.configurable ?? {}).sort()).toStrictEqual([
      "checkpoint_id",
      "checkpoint_ns",
      "thread_id",
    ]);
  });

  it.each([[""], [7]])(
    "fails closed on a tenant_id that is present and invalid (%j)",
    async (tenant) => {
      const config = { configurable: { thread_id: "r-9", tenant_id: tenant } };
      await expect(put(saverOf(), config, "c-1", 0)).rejects.toThrow();
      await expect(saverOf().putWrites(config, [["messages", "x"]], "task")).rejects.toThrow();
    },
  );
});
