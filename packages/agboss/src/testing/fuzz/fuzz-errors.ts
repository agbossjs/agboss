import { causeOptionOf } from "../../core/errors.js";
import type { GraphFuzzReport, GraphFuzzViolation } from "./fuzz-types.js";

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

  constructor(
    /** The DTO class's name. */
    readonly dto: string,
    /** What could not be satisfied: a field's constraint, or a `@Validate` check. */
    readonly constraint: string,
    /** The seed that reproduces it. */
    readonly seed: number,
    cause?: unknown,
  ) {
    super(
      `[${DtoFuzzError.code}] ${dto}: ${constraint} (seed ${String(seed)})`,
      causeOptionOf(cause),
    );
  }
}

/** A workflow the path fuzzer found wrong: the violations, and the whole report. */
export class GraphFuzzError extends Error {
  /** `GraphFuzzError`. */
  override name = "GraphFuzzError";

  constructor(
    /** What was found wrong, each with its seed and path. */
    readonly violations: readonly GraphFuzzViolation[],
    /** The whole run's report. */
    readonly report: GraphFuzzReport,
  ) {
    super(
      violations
        .map(
          (violation) =>
            `[${violation.code}] ${violation.workflow}${
              violation.pathIndex === undefined ? "" : ` path ${String(violation.pathIndex)}`
            } (seed ${String(violation.seed)}): ${violation.message}`,
        )
        .join("\n"),
    );
  }

  /** The code of the first violation. */
  get code(): GraphFuzzViolation["code"] {
    return this.violations[0]?.code ?? "fuzz.unexpected-runtime-error";
  }
}
