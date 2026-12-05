/**
 * #1471, #1472 — the out-of-order mark of a thread is the thread's own: tagged with the tenant of the run, so a tenant's
 * erasure takes it with the run's rows and another tenant's (the default one's included) is never touched, and the
 * latest checkpoint of a marked thread is read under the run's tenant.
 */
import type { RunnableConfig } from "@langchain/core/runnables";
import { emptyCheckpoint } from "@langchain/langgraph";
import { describe, expect, it } from "vitest";
import { OUT_OF_ORDER, threadOf } from "../../src/app/checkpoint-keys.js";
import { OrderedCheckpointSaver } from "../../src/app/leased-checkpointer.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { connectionTo, temporarySqlitePath } from "../infrastructure/contracts/store-kinds.js";

const config = (tenantId: string | undefined, root: string): RunnableConfig => ({
  configurable: {
    thread_id: root,
    checkpoint_ns: "",
    root_execution_id: root,
    ...(tenantId === undefined ? {} : { tenant_id: tenantId }),
  },
});

const put = (saver: OrderedCheckpointSaver, parent: RunnableConfig, id: string, step: number) =>
  saver.put(
    parent,
    { ...emptyCheckpoint(), id, channel_values: { step }, channel_versions: { step } },
    { source: "loop", step, parents: {} },
    {},
  );

describe("#1472: the thread of a config", () => {
  it("keeps the tenant the config names, and names none when it names none", () => {
    expect(threadOf(config("t-a", "r-1"), OUT_OF_ORDER)).toStrictEqual({
      configurable: {
        thread_id: "r-1",
        checkpoint_ns: OUT_OF_ORDER,
        tenant_id: "t-a",
        root_execution_id: "r-1",
      },
    });
    expect(threadOf(config(undefined, "r-1"), "")).toStrictEqual({
      configurable: { thread_id: "r-1", checkpoint_ns: "", root_execution_id: "r-1" },
    });
    // present and invalid: fails closed, never read as the default tenant
    expect(() => threadOf({ configurable: { tenant_id: 7, thread_id: "r-1" } }, "")).toThrow(
      /tenant_id/,
    );
  });
});

describe("#1472: the out-of-order mark on SQLite", () => {
  const tenantsOfMarks = (connection: ReturnType<typeof connectionTo>): string[] =>
    connection.database
      .prepare(
        "SELECT tenant_id AS tenant FROM checkpoints WHERE checkpoint_ns = ? ORDER BY tenant_id",
      )
      .all(OUT_OF_ORDER)
      .map((row) => String(row.tenant));

  it("is tagged with the tenant of the run, and read back under it", async () => {
    const connection = connectionTo(temporarySqlitePath());
    const saver = new SqliteCheckpointSaver(connection);
    const ordered = new OrderedCheckpointSaver(saver);
    await put(ordered, config("t-a", "r-1"), "b-1", 0);
    // the host's clock stepped back: the next id sorts before the first
    await put(ordered, config("t-a", "r-1"), "a-1", 1);
    expect(tenantsOfMarks(connection)).toStrictEqual(["t-a"]);
    expect((await ordered.getTuple(config("t-a", "r-1")))?.checkpoint.id).toBe("a-1");
  });

  it("goes with its tenant's erasure and never with another tenant's", async () => {
    const connection = connectionTo(temporarySqlitePath());
    const saver = new SqliteCheckpointSaver(connection);
    const ordered = new OrderedCheckpointSaver(saver);
    for (const [tenantId, root] of [
      ["t-a", "r-1"],
      ["t-b", "r-2"],
      [undefined, "r-3"],
    ] as const) {
      await put(ordered, config(tenantId, root), "b-1", 0);
      await put(ordered, config(tenantId, root), "a-1", 1);
    }
    expect(tenantsOfMarks(connection)).toStrictEqual(["default", "t-a", "t-b"]);
    await saver.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "t-a" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    expect(tenantsOfMarks(connection)).toStrictEqual(["default", "t-b"]);
    await saver.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "default" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    expect(tenantsOfMarks(connection)).toStrictEqual(["t-b"]);
  });
});
