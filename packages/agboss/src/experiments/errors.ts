import type { MessageErrorOptions } from "../core/error-options.js";
import { AGBossError } from "../core/errors.js";

/** The codes of the refusals of an online experiment (#1665). */
export type ExperimentErrorCode =
  | "experiment"
  | "experiment.invalid-weights"
  | "experiment.too-many-variants"
  | "experiment.invalid"
  | "experiment.not-found"
  | "experiment.state"
  | "experiment.conflict"
  | "experiment.not-monitored";

/** An online experiment (#1665, ADR-0048) refused: the input, a weight, a variant or a conflicting write; each refusal has a code of its own under `experiment`. */
export class ExperimentError extends AGBossError {
  static override readonly code: string = "experiment";
  declare readonly code: ExperimentErrorCode;

  constructor(options: MessageErrorOptions) {
    super(options.message, options);
  }
}

/** The weights are not whole slots, are outside `0..10 000` or add up to more than `10 000`. */
export class ExperimentInvalidWeightsError extends ExperimentError {
  static override readonly code = "experiment.invalid-weights";
  declare readonly code: typeof ExperimentInvalidWeightsError.code;
}

/** More than eight candidate variants. */
export class ExperimentTooManyVariantsError extends ExperimentError {
  static override readonly code = "experiment.too-many-variants";
  declare readonly code: typeof ExperimentTooManyVariantsError.code;
}

/** The input names no valid experiment: a missing profile or build, a repeated or reserved variant id. */
export class ExperimentInvalidError extends ExperimentError {
  static override readonly code = "experiment.invalid";
  declare readonly code: typeof ExperimentInvalidError.code;
}

/** No experiment, or no such variant of it. */
export class ExperimentNotFoundError extends ExperimentError {
  static override readonly code = "experiment.not-found";
  declare readonly code: typeof ExperimentNotFoundError.code;
}

/** The change cannot be made in the state the experiment or the variant is in (an aborted variant reweighted, a promoted experiment changed). */
export class ExperimentStateError extends ExperimentError {
  static override readonly code = "experiment.state";
  declare readonly code: typeof ExperimentStateError.code;
}

/** Writers kept winning the compare-and-set: the change was not made, nothing was overwritten. */
export class ExperimentConflictError extends ExperimentError {
  static override readonly code = "experiment.conflict";
  declare readonly code: typeof ExperimentConflictError.code;
}

/** The experiment asks for what only a running monitor does — a rollback, a stop at a spend cap, a promotion — and none runs: nothing is written. */
export class ExperimentUnmonitoredError extends ExperimentError {
  static override readonly code = "experiment.not-monitored";
  declare readonly code: typeof ExperimentUnmonitoredError.code;
}
