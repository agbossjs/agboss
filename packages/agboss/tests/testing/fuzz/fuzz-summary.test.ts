import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fuzzWorkflowPaths } from "../../../src/testing/fuzz/fuzz-workflow-paths.js";
import { FUZZ_ENV_VARIABLE, FUZZ_SEED_ENV_VARIABLE } from "../../../src/testing/fuzz/fuzz-rng.js";
import { TEST_SUMMARY_FILE_ENV_VARIABLE } from "../../../src/testing/test-summary.js";
import { FuzzShopApplication, resetShopReal } from "./fixtures/fuzz-shop.application.js";

/** #1625: `agboss test --fuzz --seed <n>` — what a fuzz run tells the CLI. */

let file: string;

beforeEach(() => {
  resetShopReal();
  file = join(mkdtempSync(join(tmpdir(), "agboss-fuzz-summary-")), "summary.jsonl");
  vi.stubEnv(TEST_SUMMARY_FILE_ENV_VARIABLE, file);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const linesOf = (): { kind: string; summary: Record<string, unknown> }[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { kind: string; summary: Record<string, unknown> });

describe("fuzz summary for agboss test --fuzz", () => {
  it("names the variable that switches the fuzz suites on", () => {
    expect(FUZZ_ENV_VARIABLE).toBe("AGBOSS_FUZZ");
  });

  it("a run that passed: its seed, counts and no violation", async () => {
    const report = await fuzzWorkflowPaths(FuzzShopApplication, { seed: 42 });

    const [line] = linesOf();
    expect(linesOf()).toHaveLength(1);
    expect(line?.kind).toBe("fuzz");
    // by name: what `agboss test --fuzz` tells the workflows nobody fuzzed from
    expect(line?.summary.workflows).toContain("shop-workflow");
    expect(line?.summary).toEqual({
      seed: 42,
      workflows: report.workflows.map((one) => one.workflow),
      pathsRun: report.totalPathsRun,
      edges: report.workflows.reduce((sum, one) => sum + one.totalEdges, 0),
      coveredEdges: report.workflows.reduce((sum, one) => sum + one.coveredEdges.length, 0),
      violations: [],
    });
  });

  it("the seed AGBOSS_FUZZ_SEED gives is the one reported, and the same seed reports the same run", async () => {
    vi.stubEnv(FUZZ_SEED_ENV_VARIABLE, "7");

    await fuzzWorkflowPaths(FuzzShopApplication);
    await fuzzWorkflowPaths(FuzzShopApplication);

    const [first, second] = linesOf();
    expect(first?.summary.seed).toBe(7);
    expect(second?.summary).toEqual(first?.summary);
  });

  it("a run that found something: the violations with their seed, written before the error is thrown", async () => {
    await expect(
      fuzzWorkflowPaths(FuzzShopApplication, { seed: 5, maxPathsPerWorkflow: 1 }),
    ).rejects.toThrow(/fuzz\.uncovered-edges/u);

    const [line] = linesOf();
    const violations = line?.summary.violations as { code: string; seed: number }[];
    expect(violations.map((one) => [one.code, one.seed])).toEqual([["fuzz.uncovered-edges", 5]]);
  });

  it("with no summary file named nothing is written", async () => {
    vi.stubEnv(TEST_SUMMARY_FILE_ENV_VARIABLE, "");

    await fuzzWorkflowPaths(FuzzShopApplication, { seed: 1 });

    expect(() => readFileSync(file, "utf8")).toThrow(/ENOENT/u);
  });
});
