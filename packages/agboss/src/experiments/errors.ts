import { AGBossError } from "../core/errors.js";

/** An online experiment (#1665, ADR-0048) refused: the input, a weight, a variant or a conflicting write. */
export class ExperimentError extends AGBossError {
  static override readonly code: string = "experiment.refused";
}

/** The weights are not whole slots, are outside `0..10 000` or add up to more than `10 000`. */
export class ExperimentInvalidWeightsError extends ExperimentError {
  static override readonly code: string = "experiment.invalid-weights";
}

/** More than eight candidate variants. */
export class ExperimentTooManyVariantsError extends ExperimentError {
  static override readonly code: string = "experiment.too-many-variants";
}

/** The input names no valid experiment: a missing profile or build, a repeated or reserved variant id. */
export class ExperimentInvalidError extends ExperimentError {
  static override readonly code: string = "experiment.invalid";
}

/** No experiment, or no such variant of it. */
export class ExperimentNotFoundError extends ExperimentError {
  static override readonly code: string = "experiment.not-found";
}

/** The change cannot be made in the state the experiment or the variant is in (an aborted variant reweighted, a promoted experiment changed). */
export class ExperimentStateError extends ExperimentError {
  static override readonly code: string = "experiment.state";
}

/** Writers kept winning the compare-and-set: the change was not made, nothing was overwritten. */
export class ExperimentConflictError extends ExperimentError {
  static override readonly code: string = "experiment.conflict";
}
