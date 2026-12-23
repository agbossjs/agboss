import { recordTestSummary } from "../test-summary.js";
import type { CrashRecoveryViolationError } from "./chaos-errors.js";
import type { CrashRecoveryReport } from "./chaos-types.js";

/** What `agboss test --chaos --json` reports of a recovery that held (#1625): the seams and scenarios, no violation. */
export function recordChaosSummary(report: CrashRecoveryReport): void {
  recordTestSummary("chaos", {
    seams: report.discoveredSeams.length,
    scenarios: report.scenariosRun,
    violations: [],
  });
}

/** What it reports of one that did not: the invariant, its site and what was found. */
export function recordChaosViolation(error: CrashRecoveryViolationError): void {
  recordTestSummary("chaos", {
    violations: [
      {
        code: error.code,
        detail: error.detail,
        ...(error.site === undefined ? {} : { site: error.site }),
      },
    ],
  });
}
