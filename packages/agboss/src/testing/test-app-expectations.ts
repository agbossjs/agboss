import type { BuiltApplication } from "../application/create-app.js";
import type { TestEnvironment } from "./environment.js";
import { checked } from "./test-app-parts.js";
import type { TestApp } from "./test-app.js";

/** `app.executionExpectations` of a test app (#1550): the instance's window of ended executions, read through the test's environment. */
export const expectationsProbeOf = (
  environment: TestEnvironment,
  probed: () => Promise<BuiltApplication>,
): Pick<TestApp, "executionExpectations"> => ({
  executionExpectations: (query) =>
    checked(environment, async () => (await probed()).app.executionExpectations(query)),
});
