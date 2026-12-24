import { recordTestSummary } from "../test-summary.js";
import type { CrashRecoverySite, CrashRecoveryViolationError } from "./chaos-errors.js";
import type { CrashRecoveryReport } from "./chaos-report.js";

/** What `agboss test --chaos --json` reports of one verification (#1625). */
export interface ChaosSummary {
  /** The root workflow the scenario started, by name: `agboss test --chaos` proves those no run names itself. */
  readonly workflows: readonly string[];
  /** How many seams the clean run reached; absent when a violation ended the verification. */
  readonly seams?: number;
  /** The run met no seam, so nothing was verified: neither held nor violated. Absent when a seam was held, or should have been. */
  readonly nothingToVerify?: true;
  /** How many scenarios ran; absent when a violation ended the verification. */
  readonly scenarios?: number;
  readonly violations: readonly {
    readonly code: string;
    readonly detail: string;
    readonly site?: CrashRecoverySite;
  }[];
}

/** A recovery that held: the seams and scenarios, no violation. */
export const chaosSummaryOf = (
  report: CrashRecoveryReport,
  workflows: readonly string[],
): ChaosSummary => ({
  workflows,
  seams: report.discoveredSeams.length,
  scenarios: report.scenariosRun,
  ...(report.discoveredSeams.length === 0 ? { nothingToVerify: true as const } : {}),
  violations: [],
});

/** One that did not: the invariant, its site and what was found. */
export const chaosViolationOf = (
  error: CrashRecoveryViolationError,
  workflows: readonly string[],
): ChaosSummary => ({
  workflows,
  violations: [
    {
      code: error.code,
      detail: error.detail,
      ...(error.site === undefined ? {} : { site: error.site }),
    },
  ],
});

/** Tells `agboss test --chaos` of a recovery that held. */
export function recordChaosSummary(
  report: CrashRecoveryReport,
  workflows: readonly string[],
): void {
  recordTestSummary("chaos", chaosSummaryOf(report, workflows));
}

/** Tells it of one that did not. */
export function recordChaosViolation(
  error: CrashRecoveryViolationError,
  workflows: readonly string[],
): void {
  recordTestSummary("chaos", chaosViolationOf(error, workflows));
}
