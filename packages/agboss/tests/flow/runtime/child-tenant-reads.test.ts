/**
 * The reads of a child's thread and of a launch's pending writes name the run's tenant (decision 61, #1471): a
 * tenant-scoped saver (PostgreSQL's) looks under "default" when a config names none and finds nothing of tenant
 * acme's run. Each read below is made over a saver that records the configs it was asked with.
 */
import { MemorySaver, emptyCheckpoint } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { atLeafCheckpoint } from "../../../src/flow/runtime/child-thread.js";
import { pendingRecordsOf } from "../../../src/flow/runtime/launch/pending-records.js";

/** A saver that keeps the `configurable` of each `list` and `getTuple` it is asked. */
function recordingSaver() {
  const saver = new MemorySaver();
  const asked: Record<string, unknown>[] = [];
  const list = saver.list.bind(saver);
  const getTuple = saver.getTuple.bind(saver);
  saver.list = (config, options) => {
    asked.push({ ...config.configurable });
    return list(config, options);
  };
  saver.getTuple = (config) => {
    asked.push({ ...config.configurable });
    return getTuple(config);
  };
  return { saver, asked };
}

const node = { configurable: { thread_id: "run-1", checkpoint_ns: "step:1", tenant_id: "acme" } };

describe("a read of a child's thread names the run's tenant", () => {
  it("the leaf of a thread is listed under the tenant of the config it is asked for", async () => {
    const { saver, asked } = recordingSaver();
    const config = { configurable: { thread_id: "run-1", checkpoint_ns: "", tenant_id: "acme" } };
    await saver.put(
      config,
      { ...emptyCheckpoint(), id: "c-1" },
      { source: "input", step: 0, parents: {} },
    );

    await atLeafCheckpoint(saver, config);

    expect(asked).toEqual([expect.objectContaining({ thread_id: "run-1", tenant_id: "acme" })]);
  });

  it("the pending writes of a launch are read under the tenant of the node's config", async () => {
    const { saver, asked } = recordingSaver();

    await pendingRecordsOf(saver, node, "launch-1");

    expect(asked).toEqual([
      expect.objectContaining({ thread_id: "run-1", checkpoint_ns: "", tenant_id: "acme" }),
    ]);
  });
});
