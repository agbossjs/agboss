import type { BuiltApplication } from "../application/create-app.js";
import type { TestApp } from "./test-app.js";
import { withSuiteTenant } from "./suite-tenant.js";
import { checked } from "./test-app-parts.js";
import type { TestEnvironment } from "./environment.js";

/** `simulate` of a test's app (#1620): a dry run, with the test's tenant and execution values where the call names none. */
export const simulatesOf = (
  environment: TestEnvironment,
  built: () => Promise<BuiltApplication>,
): Pick<TestApp, "simulate"> => ({
  simulate: (start, input, ...options) =>
    checked(environment, async () =>
      (await built()).app.simulate(start, input, ...withSuiteTenant(environment, options)),
    ),
});
