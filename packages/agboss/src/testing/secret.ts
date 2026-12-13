import { resolvedSecret, type Secret } from "../environments/secret.js";

/**
 * A resolved `Secret` for a test (#1565): what `defineEnv` hands a component for `secret("X")` once the application has
 * started — `reveal()` gives `value`, it prints as `***`. For a unit test or a transport package's own tests that build a
 * component by hand (`new GitHubChannel({ token: testSecret("ghp_x") })`) instead of starting an application. Never for
 * production: a real secret comes from a process variable through `defineEnv`.
 */
export const testSecret = (value: string, variable = "TEST_SECRET"): Secret =>
  resolvedSecret(variable, value);
