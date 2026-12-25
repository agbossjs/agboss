import type { StepEntries } from "../runtime/step-entries.js";
import { StepLocal } from "../../core/step-local.js";

/**
 * The registry of the step whose body runs now: a tool call inside it opens its entry there, and a
 * frame that registers an `onInterrupted` cleanup is recorded in it (#1341b). Its own module: the
 * frame reads it, and the registry reads the frame.
 */
export const currentSteps = new StepLocal<StepEntries>();
