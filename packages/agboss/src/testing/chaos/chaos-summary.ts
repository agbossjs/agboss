import { recordTestSummary } from "../test-summary.js";
import type { CrashRecoverySite, CrashRecoveryViolationError } from "./chaos-errors.js";
import type { CrashRecoveryReport } from "./chaos-report.js";

/** What `agboss test --chaos --json` reports of one verification (#1625). */
export interface ChaosSummary {
  /** How many seams the clean run reached; absent when a violation ended the verification. */
  readonly seams?: number;
  /** How many scenarios ran; absent when a violation ended the verification. */
  readonly scenarios?: number;
  readonly violations: readonly {
    readonly code: string;
    readonly detail: string;
    readonly site?: CrashRecoverySite;
  }[];
}

/** A recovery that held: the seams and scenarios, no violation. */
export const chaosSummaryOf = (report: CrashRecoveryReport): ChaosSummary => ({
  seams: report.discoveredSeams.length,
  scenarios: report.scenariosRun,
  violations: [],
});

/** One that did not: the invariant, its site and what was found. */
export const chaosViolationOf = (error: CrashRecoveryViolationError): ChaosSummary => ({
  violations: [
    {
      code: error.code,
      detail: error.detail,
      ...(error.site === undefined ? {} : { site: error.site }),
    },
  ],
});

/** Tells `agboss test --chaos` of a recovery that held. */
export function recordChaosSummary(report: CrashRecoveryReport): void {
  recordTestSummary("chaos", chaosSummaryOf(report));
}

/** Tells it of one that did not. */
export function recordChaosViolation(error: CrashRecoveryViolationError): void {
  recordTestSummary("chaos", chaosViolationOf(error));
}
