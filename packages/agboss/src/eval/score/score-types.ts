import type { EvalCheckKind } from "../run/report.js";
import type { CheckStatus } from "../suite/checks.js";
import type { UntrustedText } from "../mine/mine-types.js";
import type { ExecutionHistoryStatus } from "../../infrastructure/execution-history.repository.js";

/**
 * What `agboss eval score-traces` writes (#865): one line per kept execution and suite — which checks
 * of the suite passed on it. A line is structure: check names, kinds, statuses, a count of spend. The
 * reason a check failed — which for a model judge is a model's own text about production text — is
 * only there with `--show-text`, in an envelope marked untrusted that names its origin (#1453,
 * decision 18).
 */

/** The marker of a score line. */
export const TRACE_SCORE_KIND = "agboss.trace-score";

/** The version of the line's shape. */
export const TRACE_SCORE_SCHEMA_VERSION = 1;

/** The code of the anomaly mark `score-traces --mark-anomalies` writes on an execution that failed a check. */
export const SCORE_ANOMALY_CODE = "score-traces.failed";

/** Why a check did not run on a trace. */
export enum TraceCheckSkip {
  /** An earlier check failed under `EvalCascade.StopAtFirstFailure`. */
  Cascade = "cascade",
  /** The execution did not end at a finish: a judge has no output to judge. */
  NoFinish = "no-finish",
  /** A model judge, and the execution is not in the sample. */
  SampledOut = "sampled-out",
  /** A model judge, and the spend limit was reached. */
  BudgetExceeded = "budget-exceeded",
  /** A model judge, and no model judge may run (no `--max-spend`, or the Judge Gate was not asked for). */
  ModelJudgesOff = "model-judges-off",
}

/** One check of the suite on one trace. */
export interface TraceCheckScore {
  readonly check: string;
  readonly kind: EvalCheckKind;
  readonly status: CheckStatus;
  /** Why it did not run: a status of `skipped` always has one. */
  readonly skippedBecause?: TraceCheckSkip;
  /** What a model judge cost on this trace. */
  readonly spentUsd?: number;
  /** Only with `--show-text`: why the check failed, in an envelope. */
  readonly reason?: UntrustedText;
}

/** The score of one kept execution against one suite. */
export interface TraceScore {
  readonly kind: typeof TRACE_SCORE_KIND;
  readonly schemaVersion: typeof TRACE_SCORE_SCHEMA_VERSION;
  readonly suite: string;
  readonly tenantId: string;
  readonly executionId: string;
  readonly workflow: string;
  readonly startedAt: string;
  readonly status: ExecutionHistoryStatus;
  /** Every check that ran passed; `undefined` when no check ran at all. */
  readonly passed: boolean | undefined;
  readonly checks: readonly TraceCheckScore[];
  readonly spentUsd: number;
  readonly spentTokens: number;
}

/** What a scoring read and did, in counts. */
export interface TraceScoresSummary {
  /** Execution-and-suite pairs scored. */
  readonly scored: number;
  readonly passed: number;
  readonly failed: number;
  /** Scored, and no check of the suite ran on it. */
  readonly unchecked: number;
  /** Records read and not scored, by why. */
  readonly skipped: {
    readonly payloadCompacted: number;
    readonly noSuite: number;
  };
  /** Executions an anomaly mark was written on. */
  readonly marked: number;
  readonly spentUsd: number;
  readonly spentTokens: number;
  /** The limit that stopped the model judges; absent while none was reached. */
  readonly budgetExceeded?: "spend" | "tokens";
}
