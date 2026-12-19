import { LimitError } from "../../core/error-families/limit-errors.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { isExecutionCancelled } from "../../core/execution-cancelled.js";
import { isGraphInterrupt } from "../../langchain-adapter/graph.js";
import { SimulationError } from "../../core/error-families/simulation-errors.js";
import { HeldStepError } from "./hold-errors.js";

/**
 * The errors of the v2 runtime (#272, #261 Q42, S9, S22): each a plain record in state when an
 * `.onError` catches it, so it holds after a resume.
 */

/**
 * What a step's code may throw that is not its failure (S21, S22): a limit, a cancel or a pause —
 * passed on as it is, never wrapped in the step's error.
 */
export const passesThrough = (error: unknown): boolean =>
  isGraphInterrupt(error) ||
  error instanceof LimitError ||
  isExecutionCancelled(error) ||
  error instanceof ExecutionError.Erased ||
  // a step that must not run (#1458): the pass ends with the execution held, never the step's failure
  error instanceof HeldStepError ||
  // a dry run (#1620) that cannot answer a write or refuses a seam ends the run, never a step's failure
  error instanceof SimulationError;
