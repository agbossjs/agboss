/**
 * #1324: the graph engine of 0.1.1 is LangGraph, and no LangGraph type is part of the public API of
 * the root, the describe, the testing or the testing/faults entries — a store author reads `@agboss/core/stores` for pure
 * functions (`stepOf`, `NO_STEP`, …), and the savers that hold LangGraph types live in
 * `@agboss/core/internal`. #1553: the stores entry re-exports the checkpoint saver contract a store's
 * saver is written against (LangGraph's own classes, through the adapter) — those names and no other
 * LangChain one.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const reports = new URL("../../api/", import.meta.url).pathname;
const reportOf = (name: string): string => readFileSync(join(reports, name), "utf8");

describe("#1324: LangGraph stays out of the public API", () => {
  it.each([
    "agboss.api.md",
    "agboss-describe.api.md",
    "agboss-testing.api.md",
    "agboss-testing-faults.api.md",
  ])("%s imports nothing from LangGraph", (name) => {
    expect(reportOf(name)).not.toMatch(/@langchain\/langgraph/);
  });

  it("#1553: agboss-stores.api.md imports from LangChain the checkpoint saver contract only", () => {
    const imports = [
      ...reportOf("agboss-stores.api.md").matchAll(
        /^import (?:type )?\{ (\w+) \} from '(@langchain\/[^']+)';$/gmu,
      ),
    ].map(([, name, from]) => `${String(from)}:${String(name)}`);

    expect(imports.sort()).toEqual([
      "@langchain/core/runnables:RunnableConfig",
      "@langchain/langgraph-checkpoint:BaseCheckpointSaver",
      "@langchain/langgraph-checkpoint:ChannelVersions",
      "@langchain/langgraph-checkpoint:Checkpoint",
      "@langchain/langgraph-checkpoint:CheckpointListOptions",
      "@langchain/langgraph-checkpoint:CheckpointMetadata",
      "@langchain/langgraph-checkpoint:CheckpointTuple",
      "@langchain/langgraph-checkpoint:PendingWrite",
      "@langchain/langgraph-checkpoint:WRITES_IDX_MAP",
      "@langchain/langgraph-checkpoint:copyCheckpoint",
      "@langchain/langgraph-checkpoint:emptyCheckpoint",
    ]);
    expect(reportOf("agboss-stores.api.md").match(/@langchain\//gu)).toHaveLength(imports.length);
  });

  it("the checkpoint savers are internal (#1599: the saver capability type is on /stores too); the stores keep the pure functions", () => {
    const internal = reportOf("agboss-internal.api.md");
    const stores = reportOf("agboss-stores.api.md");

    for (const name of ["SqliteCheckpointSaver", "hasLatestByStep"]) {
      expect(internal).toContain(name);
      expect(stores).not.toContain(name);
    }
    expect(internal).toContain("LatestByStepCheckpointSaver");
    for (const name of [
      "stepOf",
      "NO_STEP",
      "compareCodePoints",
      "newestFirstOrder",
      "childThreadOf",
    ]) {
      expect(stores).toContain(name);
    }
  });
});
