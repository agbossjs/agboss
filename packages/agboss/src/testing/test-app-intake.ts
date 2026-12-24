import type { BuiltApplication } from "../application/create-app.js";
import type { TestEnvironment } from "./environment.js";
import { withSuiteTenant } from "./suite-tenant.js";
import { checked } from "./test-app-parts.js";
import type { TestApp } from "./test-app.js";

/**
 * `enqueue` and `enqueueResume` of a test's app (#1614): the same calls as in production — the test's tenant and execution
 * values where the call names none — built on first use. A worker instance of the test (`instances: [{ role }]`) claims what
 * they queue on the test's clock.
 */
export const intakeOf = (
  environment: TestEnvironment,
  built: () => Promise<BuiltApplication>,
): Pick<TestApp, "enqueue" | "enqueueResume"> => ({
  enqueue: (start, input, ...options) =>
    checked(environment, async () =>
      (await built()).app.enqueue(start, input, ...withSuiteTenant(environment, options)),
    ),
  enqueueResume: (request, options) =>
    checked(environment, async () => (await built()).app.enqueueResume(request, options)),
});
