import type { EvalReplayedCheck, EvalReplayedRun, EvalReplaySession } from "./report-replay.js";
import type { EvalJudgedSnapshot } from "./judged-snapshot.js";
import type { EvalBudgetReport } from "./spend-meter.js";
import { type Usd } from "../../units/index.js";
import type { JudgeMetrics } from "../../components/judge-decorators.js";
import { CheckStatus, type EvalCascade } from "../suite/checks.js";
import type { EvalRunComparison } from "./comparison.js";
import type { EvalRunChaos } from "../chaos/chaos-failure.js";
import type { EvalCaseExpectation, EvalExecutionTrace } from "./trace.js";
import type { EvalModelUse } from "./ran-on.js";
import type { EvalObserved } from "../suite/variant-relation.js";
import type { ComponentKind } from "../../flow/runtime/records.js";
import type { EvalTier } from "../suite/tier.js";
import type { EvalRunPolicy } from "../suite/policy.js";
import { caseMetricsOf, type EvalCaseMetrics } from "./case-metrics.js";
import type { CaseAttribution } from "../intent/failure-attribution.js";
import { EvalRunMode, EvalStopReason } from "./report-modes.js";

export { EvalRunMode, EvalStopReason };

/**
 * The run artifact of `agboss eval run --report <run.json>` (#396 PR 2, S3): every case run `runs`
 * times, each run's checks in order, pass@k and pass^k per case and for the suite. Plain JSON — the
 * file a later run compares against (`--baseline`, #396 PR 3) — so it carries its `kind` and the
 * version of its schema.
 */

/** What every run artifact says it is. */
export const EVAL_RUN_KIND = "agboss.eval-run";

/**
 * The version of the artifact's shape a run writes: a reader refuses one it does not know. 2 (#397
 * PR 2) adds each run's `trace` and each case's `expectation`; 3 (#397 PR 3) what the run ran on —
 * `profile`, `agbossVersion`, `models`, `piiPolicies`; 4 (#397 PR 5b) each run's `tenantId`;
 * 5 (#1328) the spend split into execution and judge, `Date` timestamps, `judges`, and each check's
 * `kind`; 6 (#864) the run's `mode`, each case's `planned` / `executed` / `failed` / `skipped` runs and
 * `stopReason` in place of its `runs`, and `pass@k` that may be `"unknown"`. Only the current version
 * is read: an older artifact is re-run, not converted.
 */
export const EVAL_RUN_SCHEMA_VERSION = 6;

/** The version this agboss reads. */
export type EvalRunSchemaVersion = typeof EVAL_RUN_SCHEMA_VERSION;

/**
 * What a pass@k or a pass^k is (#864): known, or `"unknown"` when the runs that did not run could
 * still have decided it. One type for both: a skipped run is never counted as a pass or a failure.
 */
export type EvalPassOutcome = boolean | "unknown";

/** What decided one check: the tools expectations, a judge, or the metamorphic variants. */
export enum EvalCheckKind {
  Tools = "tools",
  /** The case's `retrieval` expectations (#887): $0, never counted as a judge call. */
  Retrieval = "retrieval",
  Judge = "judge",
  Metamorphic = "metamorphic",
}

/** What one check decided on one run. */
export interface EvalCheckResult extends EvalReplayedCheck {
  /** `trajectory`, `metamorphic`, or the judge's `name`. */
  readonly check: string;
  /** What decided it: a judge named `trajectory` is still a `Judge`. */
  readonly kind: EvalCheckKind;
  readonly status: CheckStatus;
  /** Why it failed. */
  readonly reason?: string;
  /** The failed check that skipped it (`EvalCascade.StopAtFirstFailure`). */
  readonly skippedBy?: string;
  /** What a judge measured. */
  readonly metrics?: JudgeMetrics;
  /** What a judge's model calls cost, in USD (a model judge only). */
  readonly spentUsd?: Usd;
  /** What the same calls used, in tokens (input plus output): a model judge's, a variant's runs'. */
  readonly spentTokens?: number;
}

/** Why a run has no checks: a turn failed or paused before the last one ended. */
export interface EvalRunError {
  readonly code: string;
  readonly message: string;
}

/** One run of a case: its turns on one thread, then its checks on the last turn. */
export interface EvalRunResult extends EvalReplayedRun {
  /** 1 to `runs`. */
  readonly run: number;
  readonly threadId: string;
  /**
   * The tenant its turns ran for — the case's `tenant`, else the default one (#397 PR 5b,
   * schemaVersion 4): with `threadId` and `executionId`, the run's own records. Absent before 4.
   */
  readonly tenantId?: string;
  /** The last turn's execution: the one the checks judged. */
  readonly executionId?: string;
  /** The finish the last turn ended at; none when it paused or failed. */
  readonly finish?: string;
  /** Every check that ran passed (a skipped one fails the run, S2 Q6). */
  readonly passed: boolean;
  readonly checks: readonly EvalCheckResult[];
  /** The turn that could not end, when one could not (its checks then do not run). */
  readonly error?: EvalRunError;
  /** What the run's turns cost: the candidate's own executions, in USD. */
  readonly executionUsd: Usd;
  /** What the judges' model calls cost, in USD. */
  readonly judgeUsd: Usd;
  /** `executionUsd` and `judgeUsd`. */
  readonly totalUsd: Usd;
  /** The tokens the run's own turns spent (not its judges' or its variants'): what `--max-tokens` counts (#884). */
  readonly executionTokens?: number;
  /**
   * The last turn's execution step by step, masked (#397 PR 2, schemaVersion 2); absent when that
   * turn threw before it had a record, and in a version 1 artifact.
   */
  readonly trace?: EvalExecutionTrace;
  /**
   * What the last turn showed of itself: its status, finish, route and tools — non-gating history, never
   * what a case expects (#862, #1453 decision 52). Absent in an artifact written before it.
   */
  readonly observed?: EvalObserved;
  /**
   * The run of a suite of one node (#862), which keeps no trace, was satisfied from `.agboss/eval-cache/` (#863):
   * it ran no model. Absent or `false` means it ran live.
   */
  readonly isReplayed?: boolean;
  /**
   * What the judges were shown of the last turn, masked (#871, decision 107): kept for a run that had a judge check, so a judge
   * can be run again on it — `agboss eval rescore-baseline` — with no agent run. Absent in an artifact written before it.
   */
  readonly judged?: EvalJudgedSnapshot;
}

/**
 * One case over its planned runs (#864). `executed` = `passed` + `failed`; `planned` = `executed` +
 * `skipped`. A skipped run is never counted as a pass or a failure, and has no entry in `runResults`.
 */
export interface EvalCaseReport {
  readonly name: string;
  /** The hash of the case as written and the suite's checks: a changed case is not compared. */
  readonly caseHash: string;
  /** The runs the suite asked for: the k. */
  readonly planned: number;
  /** The runs that ran. */
  readonly executed: number;
  /** How many of the executed runs passed. */
  readonly passed: number;
  /** How many of the executed runs failed. */
  readonly failed: number;
  /** The planned runs that did not run. */
  readonly skipped: number;
  /** Why runs were skipped; absent when none were. */
  readonly stopReason?: EvalStopReason;
  /**
   * At least one run passed; `false` only when every planned run ran and failed; `"unknown"` when
   * no run passed and some were skipped.
   */
  readonly passAtK: EvalPassOutcome;
  /**
   * Every planned run ran and passed; `false` once a run failed (decided: the fast gate stops
   * there); `"unknown"` when none failed but some were skipped (the budget ended the case).
   */
  readonly passHatK: EvalPassOutcome;
  /** Some executed runs passed and some failed: a candidate for deterministic code, not a longer prompt. */
  readonly isUnstable: boolean;
  readonly runResults: readonly EvalRunResult[];
  /** What the case expects, as written (#397 PR 2, schemaVersion 2). */
  readonly expectation?: EvalCaseExpectation;
  /** Its tier (#864): what a baseline section it belongs to is made of. */
  readonly tier?: EvalTier;
  /** `<dimension>:<value>` ids of the cohorts it is in, the suite's `*` always (#864). */
  readonly cohorts?: readonly string[];
  /** It guards an invariant: its cohort's tolerance is 0 (#864). */
  readonly isInvariant?: boolean;
  /** What it cost and how it went per executed run: a baseline keeps it for the ratchet and the Pareto budgets (#864). */
  readonly metrics?: EvalCaseMetrics;
  /** Why a failed approved case failed (#1449): a note, never a verdict; no gate reads it and a baseline never keeps it. */
  readonly attribution?: CaseAttribution;
}

/** The suite's totals. */
export interface EvalRunSummary {
  readonly cases: number;
  /** Cases with pass@k. */
  readonly passAtK: number;
  /** Cases whose pass@k is `"unknown"`: counted in neither this nor the failing ones. */
  readonly passAtKUnknown: number;
  /** The runs planned, run and skipped, over every case. */
  readonly plannedRuns: number;
  readonly executedRuns: number;
  readonly skippedRuns: number;
  /** Cases with pass^k. */
  readonly passHatK: number;
  /** Cases whose pass^k is `"unknown"`: counted in neither this nor the failing ones. */
  readonly passHatKUnknown: number;
  readonly unstable: number;
  /** Judge checks that ran, and those the cascade skipped. */
  readonly judgeCalls: number;
  readonly skippedByCascade: number;
}

/** What a run ran on: the application or the workflow, by name and version. */
export interface EvalRunComponent {
  readonly name: string;
  readonly version: string;
}

/** What a run spent: every turn's execution, every judge's model calls, and both, in USD. */
export interface EvalRunSpend {
  /** The candidate's executions only: what a baseline compares. */
  readonly executionUsd: Usd;
  readonly judgeUsd: Usd;
  readonly totalUsd: Usd;
}

/** The whole run artifact. */
export interface EvalRunReport extends EvalReplaySession {
  readonly kind: typeof EVAL_RUN_KIND;
  readonly schemaVersion: EvalRunSchemaVersion;
  readonly suite: string;
  readonly application: EvalRunComponent;
  readonly workflow: EvalRunComponent;
  /** The workflow's fingerprint (`agboss describe --json`): what the runs ran on. */
  readonly configHash: string;
  readonly start: string;
  /**
   * The node a suite of one node ran (#862): for such a suite `workflow` names it with the
   * application's version, `start` is its name and `configHash` the digest of the node's source with its closure
   * (#1466; the hash of its kind and name when the run was given no digest). Absent for a suite of a workflow.
   */
  readonly target?: {
    readonly kind: ComponentKind.Agent | ComponentKind.Router;
    readonly name: string;
  };
  /** How many times each case was planned to run: the k of pass@k. */
  readonly runs: number;
  /** How the suite was run (#864): `FastGate` may stop a case early, `StabilityMeasurement` never does. */
  readonly mode: EvalRunMode;
  readonly cascade: EvalCascade;
  /** The application's `Clock`; ISO 8601 in the file. */
  readonly startedAt: Date;
  readonly endedAt: Date;
  readonly cases: readonly EvalCaseReport[];
  readonly summary: EvalRunSummary;
  readonly spend: EvalRunSpend;
  /** The tier the run covered: `core` ran the core cases only, `full` every case (#864); absent before it. */
  readonly tier?: EvalTier;
  /** What its suite says of the gate: the tolerance, the Pareto budgets and the noise floor a comparison reads (#864). */
  readonly policy?: EvalRunPolicy;
  /** The profile it ran on (`--profile`, schemaVersion 3); absent for the workflow as written. */
  readonly profile?: string;
  /** The AGBoss version that ran it (schemaVersion 3). */
  readonly agbossVersion?: string;
  /** Every agent's and model router's model and provider (schemaVersion 3). */
  readonly models?: readonly EvalModelUse[];
  /** Every model judge the suite ran, with the provider it was pinned to (schemaVersion 5). */
  readonly judges?: readonly EvalModelUse[];
  /** The PII policies that masked its records and traces (schemaVersion 3). */
  readonly piiPolicies?: readonly string[];
  /** `--metamorphic` (#396 PR 7): every case's variants ran too, as the check `metamorphic`. */
  readonly metamorphic?: boolean;
  /** What `--chaos` injected into the run's model calls (#396 PR 6); absent without it. */
  readonly chaos?: EvalRunChaos;
  /** What `--max-spend` / `--max-tokens` allowed and the run spent; absent without a limit (#884). */
  readonly budget?: EvalBudgetReport;
  /** The run against `--baseline <run.json>` (#396 PR 3); absent without one. */
  readonly baseline?: EvalRunComparison;
}

/** The pass@k of `executed` runs of `planned`: `"unknown"` while a run not run could still pass. */
function passAtKOf(passed: number, planned: number, executed: number): EvalPassOutcome {
  if (passed > 0) return true;
  return executed >= planned ? false : "unknown";
}

/**
 * The pass^k of a case (#864): a failed run decides it (`false`), whatever was skipped after;
 * with no failure it is `true` once every planned run ran, `"unknown"` while some were skipped
 * (a budget that ended the case early: neither a false `true` nor a false `false`).
 */
function passHatKOf(failed: number, planned: number, executed: number): EvalPassOutcome {
  if (failed > 0) return false;
  if (executed === 0 && planned === 0) return false;
  return executed >= planned ? true : "unknown";
}

/**
 * A case's report from its runs (#864): pass@k = a run passed (`"unknown"` when none did and some
 * were skipped), pass^k = `false` at the first failed run, `true` when every planned run ran and passed,
 * `"unknown"` when none failed and some were skipped.
 */
export function caseReportOf(
  found: {
    readonly name: string;
    readonly caseHash: string;
    readonly planned: number;
    /** The tier, cohorts and invariant flag the report carries (#864). */
    readonly labels?: Pick<EvalCaseReport, "tier" | "cohorts" | "isInvariant">;
  },
  runResults: readonly EvalRunResult[],
  stopReason?: EvalStopReason,
): EvalCaseReport {
  const { name, caseHash, planned } = found;
  const metrics = caseMetricsOf(runResults);
  const executed = runResults.length;
  const passed = runResults.filter((result) => result.passed).length;
  const failed = executed - passed;
  const skipped = planned - executed;
  return {
    name,
    caseHash,
    planned,
    executed,
    passed,
    failed,
    skipped,
    ...(skipped === 0 || stopReason === undefined ? {} : { stopReason }),
    passAtK: passAtKOf(passed, planned, executed),
    passHatK: passHatKOf(failed, planned, executed),
    isUnstable: passed > 0 && failed > 0,
    runResults,
    ...found.labels,
    ...(metrics === undefined ? {} : { metrics }),
  };
}

/** The suite's totals over its cases. */
export function summaryOf(cases: readonly EvalCaseReport[]): EvalRunSummary {
  const checks = cases.flatMap((found) => found.runResults.flatMap((result) => result.checks));
  const judges = checks.filter(isJudgeResult);
  const sumOf = (pick: (found: EvalCaseReport) => number): number =>
    cases.reduce((sum, found) => sum + pick(found), 0);
  return {
    cases: cases.length,
    passAtK: cases.filter((found) => found.passAtK === true).length,
    passAtKUnknown: cases.filter((found) => found.passAtK === "unknown").length,
    plannedRuns: sumOf((found) => found.planned),
    executedRuns: sumOf((found) => found.executed),
    skippedRuns: sumOf((found) => found.skipped),
    passHatK: cases.filter((found) => found.passHatK === true).length,
    passHatKUnknown: cases.filter((found) => found.passHatK === "unknown").length,
    unstable: cases.filter((found) => found.isUnstable).length,
    judgeCalls: judges.filter((check) => check.status !== CheckStatus.Skipped).length,
    skippedByCascade: checks.filter((check) => check.skippedBy !== undefined).length,
  };
}

/** The name of the trajectory check in reports. */
export const TRAJECTORY_CHECK = "trajectory";

/** The name of the retrieval check in reports (#887). */
export const RETRIEVAL_CHECK = "retrieval";

/** The name of the `--metamorphic` check in reports (#396 PR 7). */
export const METAMORPHIC_CHECK = "metamorphic";

/** Whether a result is a judge's: the tools and metamorphic checks are neither counted as judge calls nor calibrated. */
export const isJudgeResult = (check: EvalCheckResult): boolean =>
  check.kind === EvalCheckKind.Judge;
