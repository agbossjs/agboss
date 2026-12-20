import { describe, expect, it } from "vitest";
import { DtoFuzzError, GraphFuzzError } from "../../../src/testing/fuzz/fuzz-errors.js";
import type { GraphFuzzReport, GraphFuzzViolation } from "../../../src/testing/fuzz/fuzz-types.js";

/** #1623 — what a failed fuzz run reads as in a test runner's output. */

const violation = (code: GraphFuzzViolation["code"], pathIndex?: number): GraphFuzzViolation => ({
  code,
  workflow: "shop-workflow",
  seed: 42,
  message: `found ${code}`,
  ...(pathIndex === undefined ? {} : { pathIndex }),
});

const report = (violations: readonly GraphFuzzViolation[]): GraphFuzzReport => ({
  seed: 42,
  totalPathsRun: 7,
  workflows: [],
  violations,
});

describe("GraphFuzzError", () => {
  it("opens with the count by code and the seed, then one line per violation", () => {
    const violations = [
      violation("fuzz.dangling-compensation", 3),
      violation("fuzz.dangling-compensation", 5),
      violation("fuzz.uncovered-edges"),
    ];
    const error = new GraphFuzzError({ violations, report: report(violations) });
    expect(error.message).toBe(
      [
        "fuzzWorkflowPaths: 3 violation(s) after 7 path(s) — 2 × fuzz.dangling-compensation, 1 × fuzz.uncovered-edges; reproduce with { seed: 42 } (or AGBOSS_FUZZ_SEED=42)",
        "  [fuzz.dangling-compensation] shop-workflow path 3 (seed 42): found fuzz.dangling-compensation",
        "  [fuzz.dangling-compensation] shop-workflow path 5 (seed 42): found fuzz.dangling-compensation",
        "  [fuzz.uncovered-edges] shop-workflow (seed 42): found fuzz.uncovered-edges",
      ].join("\n"),
    );
    expect(error.code).toBe("fuzz.dangling-compensation");
    expect(error.name).toBe("GraphFuzzError");
    expect(error.violations).toBe(violations);
    expect(error.report.totalPathsRun).toBe(7);
  });
});

describe("DtoFuzzError", () => {
  it("names the DTO, the constraint and the seed, and keeps its cause", () => {
    const cause = new RangeError("no text value keeps its constraints");
    const error = new DtoFuzzError({
      dto: "OrderDto",
      constraint: 'field "id": nothing',
      seed: 7,
      cause,
    });
    expect(error.message).toBe('[fuzz.dto-unsatisfiable] OrderDto: field "id": nothing (seed 7)');
    expect(error.code).toBe("fuzz.dto-unsatisfiable");
    expect(DtoFuzzError.code).toBe("fuzz.dto-unsatisfiable");
    expect(error.name).toBe("DtoFuzzError");
    expect([error.dto, error.constraint, error.seed]).toEqual([
      "OrderDto",
      'field "id": nothing',
      7,
    ]);
    expect(error.cause).toBe(cause);
    expect(new DtoFuzzError({ dto: "A", constraint: "b", seed: 1 }).cause).toBeUndefined();
  });
});
