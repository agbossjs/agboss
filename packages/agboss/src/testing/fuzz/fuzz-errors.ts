import { causeOptionOf } from "../../core/errors.js";
import type { GraphFuzzReport, GraphFuzzViolation } from "./fuzz-types.js";
import { defined } from "../defined.js";

/**
 * What the fuzzers fail with (#1623): every message opens with its `[code]` and names the seed
 * that reproduces it.
 */

/** A `@Dto` whose constraints no value can satisfy (`[fuzz.dto-unsatisfiable]`). */
export class DtoFuzzError extends Error {
  /** `fuzz.dto-unsatisfiable`. */
  static readonly code = "fuzz.dto-unsatisfiable" as const;
  /** `fuzz.dto-unsatisfiable`. */
  readonly code = DtoFuzzError.code;
  /** `DtoFuzzError`. */
  override name = "DtoFuzzError";

  /** The DTO class's name. */
  readonly dto: string;
  /** What could not be satisfied: a field's constraint, or a `@Validate` check. */
  readonly constraint: string;
  /** The seed that reproduces it. */
  readonly seed: number;

  constructor(options: {
    readonly dto: string;
    readonly constraint: string;
    readonly seed: number;
    readonly cause?: unknown;
  }) {
    const { dto, constraint, seed, cause } = options;
    super(
      `[${DtoFuzzError.code}] ${dto}: ${constraint} (seed ${String(seed)})`,
      causeOptionOf(cause),
    );
    this.dto = dto;
    this.constraint = constraint;
    this.seed = seed;
  }
}

/** One violation's line: its code, workflow and path, its seed, what was found. */
const lineOf = (violation: GraphFuzzViolation): string => {
  const path = violation.pathIndex === undefined ? "" : ` path ${String(violation.pathIndex)}`;
  return `  [${violation.code}] ${violation.workflow}${path} (seed ${String(violation.seed)}): ${violation.message}`;
};

/** What a runner prints: how many, by code, the seed that reproduces them, then one line each. */
function summaryOf(violations: readonly GraphFuzzViolation[], report: GraphFuzzReport): string {
  const counts = new Map<string, number>();
  for (const { code } of violations) counts.set(code, (counts.get(code) ?? 0) + 1);
  const byCode = [...counts].map(([code, count]) => `${String(count)} × ${code}`).join(", ");
  const seed = String(report.seed);
  const head = `fuzzWorkflowPaths: ${String(violations.length)} violation(s) after ${String(report.totalPathsRun)} path(s) — ${byCode}; reproduce with { seed: ${seed} } (or AGBOSS_FUZZ_SEED=${seed})`;
  return [head, ...violations.map(lineOf)].join("\n");
}

/** A workflow the path fuzzer found wrong: the violations, and the whole report. */
export class GraphFuzzError extends Error {
  /** `GraphFuzzError`. */
  override name = "GraphFuzzError";

  /** What was found wrong, each with its seed and path. */
  readonly violations: readonly GraphFuzzViolation[];
  /** The whole run's report. */
  readonly report: GraphFuzzReport;
  /** The code of the first violation. */
  readonly code: GraphFuzzViolation["code"];

  /** `violations`: at least one — thrown only for what was found wrong. */
  constructor(options: {
    readonly violations: readonly GraphFuzzViolation[];
    readonly report: GraphFuzzReport;
    readonly cause?: unknown;
  }) {
    const { violations, report, cause } = options;
    super(summaryOf(violations, report), causeOptionOf(cause));
    this.violations = violations;
    this.report = report;
    this.code = defined(violations[0]).code;
  }
}
