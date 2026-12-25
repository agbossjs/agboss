import { forwardedCommandsOf } from "../application/experiment-calls.js";
import type { BuiltApplication } from "../application/create-app.js";
import type { TestApp } from "./test-app.js";

/** `experiments` of a test app (#1665), over `check` (the test environment's guard) and the built application. */
export const experimentsProbeOf = (
  check: <T>(work: () => Promise<T>) => Promise<T>,
  probed: () => Promise<BuiltApplication>,
): Pick<TestApp, "experiments"> => ({
  experiments: forwardedCommandsOf(async () => (await probed()).app.experiments, check),
});
