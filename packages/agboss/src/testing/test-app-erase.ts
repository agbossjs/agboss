import type { BuiltApplication } from "../application/create-app.js";
import type { TestApp } from "./test-app.js";

/** What a test app answers of erasure (#1471), also while it stops: `eraseData`, its status and its cancel. */
export type ErasureProbes = Pick<TestApp, "eraseData" | "cancelErasure" | "erasureStatus">;

/** The probes over `check` (the test environment's guard) and the built application. */
export const erasureProbesOf = (
  check: <T>(work: () => Promise<T>) => Promise<T>,
  probed: () => Promise<BuiltApplication>,
): ErasureProbes => ({
  eraseData: (a, b) => check(async () => (await probed()).app.eraseData(a, b)),
  cancelErasure: (id) => check(async () => (await probed()).app.cancelErasure(id)),
  erasureStatus: (id) => check(async () => (await probed()).app.erasureStatus(id)),
});
