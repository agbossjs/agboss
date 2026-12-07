/** #870 decision 100: the ledger's findings use whether the project really has a baseline, not a constant. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hasBaselineIn } from "../../src/eval/approve-analysis.js";

describe("hasBaselineIn", () => {
  it("is false for a folder that is missing, empty or holds no baseline, true once one is saved", () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-baseline-"));
    const dir = join(root, "eval-suites", "baselines");
    expect(hasBaselineIn(dir)).toBe(false);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "notes.txt"), "not a baseline");
    expect(hasBaselineIn(dir)).toBe(false);
    writeFileSync(join(dir, "refunds-eval-suite.baseline.json"), "{}");
    expect(hasBaselineIn(dir)).toBe(true);
  });
});
