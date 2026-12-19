import type { AnyTenantApp } from "../app/types.js";

/**
 * `app.watchExecution` of a test's app (#1613): an iterable, so the app is built when the first event is asked for and
 * each event is read from the stream store as the reader asks — the call is not one await.
 */
export const watchOf = (
  probed: () => Promise<{ readonly app: AnyTenantApp }>,
): AnyTenantApp["watchExecution"] =>
  async function* watchExecution(rootExecutionId, options) {
    yield* (await probed()).app.watchExecution(rootExecutionId, options);
  };
