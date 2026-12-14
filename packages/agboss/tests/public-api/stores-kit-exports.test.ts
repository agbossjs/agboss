/**
 * #1599: what a store author of a checkpoint saver and of a payload write needs is on the public
 * `@agboss/core/stores` entry — LangGraph's `WRITES_IDX_MAP` (the one `@langchain/langgraph-checkpoint` exports,
 * not a second copy), the `LatestByStepCheckpointSaver` capability type (also still on `/internal`) and
 * `erasedWriteOf`, the refusal of a late write into an erased tree.
 */
import { readFileSync } from "node:fs";
import { WRITES_IDX_MAP as langGraphWritesIdxMap } from "../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/index.js";
import { erasedWriteOf as coreErasedWriteOf } from "../../src/infrastructure/erasure-write.js";
import {
  erasedWriteOf,
  WRITES_IDX_MAP,
  type LatestByStepCheckpointSaver,
  type WrittenTree,
} from "../../src/stores/index.js";

const report = (name: string): string =>
  readFileSync(new URL(`../../api/${name}.api.md`, import.meta.url), "utf8");

describe("#1599: the store kit on @agboss/core/stores", () => {
  it("WRITES_IDX_MAP is LangGraph's own map, special writes at negative indexes", () => {
    expect(WRITES_IDX_MAP).toBe(langGraphWritesIdxMap);
    expect(Object.values(WRITES_IDX_MAP).every((index) => index < 0)).toBe(true);
  });

  it("erasedWriteOf is the core's helper: ExecutionError.Erased naming the writer", () => {
    const tree: WrittenTree = { tenantId: "t", rootExecutionId: "root" };
    const error = erasedWriteOf(tree, "putWrites");

    expect(erasedWriteOf).toBe(coreErasedWriteOf);
    expect(error).toBeInstanceOf(ExecutionError.Erased);
  });

  it("LatestByStepCheckpointSaver is a type of /stores and stays on /internal", () => {
    const method: keyof LatestByStepCheckpointSaver = "latestByStep";

    expect(method).toBe("latestByStep");
    expect(report("agboss-stores")).toContain("LatestByStepCheckpointSaver");
    expect(report("agboss-internal")).toContain("LatestByStepCheckpointSaver");
  });
});
