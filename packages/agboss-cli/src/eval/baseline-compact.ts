import {
  CheckStatus,
  EvalTier,
  type EvalCaseMetrics,
  type EvalCaseReport,
  type EvalModelUse,
  type EvalPassOutcome,
  type EvalRunReport,
  type EvalRunSpend,
  type EvalRunSummary,
  type EvalStopReason,
} from "@agboss/core/eval";
import { caseNodesOf, type CaseEvidence } from "./node-coverage/evidence.js";

/** Compact baseline snapshot kind (`--save-baseline`). */
export const EVAL_BASELINE_KIND = "agboss.eval-baseline";
/**
 * 2 (#1328): the profile, models and judges it ran on, `executionUsd` average, ISO 8601 timestamps;
 * 3 (#864): the run's `mode`, each case's planned / executed / failed / skipped runs and `stopReason`;
 * and — the format of this version — no timestamp, two sections (`core`, `full`) each with the surface
 * hashes it was measured against, each case's tier, cohorts and metrics, and the anchor of its ratchet.
 */
export const EVAL_BASELINE_SCHEMA_VERSION = 3;

/** One case of a section. */
export interface CompactBaselineCase {
  readonly caseId: string;
  readonly caseHash: string;
  readonly tier: EvalTier;
  /** `<dimension>:<value>` ids; the suite's `*` always. */
  readonly cohorts: readonly string[];
  readonly isInvariant?: boolean;
  readonly planned: number;
  readonly executed: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly stopReason?: EvalStopReason;
  readonly passAtK: EvalPassOutcome;
  readonly passHatK: EvalPassOutcome;
  readonly flaky: boolean;
  readonly avgSpendUsd: number;
  /** What a Pareto budget and the ratchet read: the case's mean per executed run. */
  readonly metrics?: EvalCaseMetrics;
  readonly verdictSummary: string;
  /** What the case's runs saw of each node (#867): the figures `eval coverage` unions; none for a case that ran no node. */
  readonly nodes?: CaseEvidence["nodes"];
  /** The branches its runs took, `<router>><target>` (#867). */
  readonly branches?: CaseEvidence["branches"];
}

/**
 * What a section was measured on that no surface holds (#863, decision 80 of #1453): the `@agboss/core` it ran
 * on, the digest of the project's lockfile and the hash of the project's policy surface. A dependency bump never asks for a signature, so neither is in
 * the policy surface; `eval run --affected` runs the suite again when any of the three moved.
 */
export interface BaselineRuntime {
  readonly coreVersion?: string;
  readonly lockfileDigest?: string;
  /**
   * The hash of the project's policy surface (`gates.yaml`, scripts, test-runner config, the compiler options that
   * change what runs — a tsconfig change moves it — and the signature level, decision 80): a section's surfaces
   * are the suite's own, so the project's is recorded here.
   */
  readonly projectPolicy?: string;
  /** A workflow suite only: the identity of the application it runs on (`applicationIdentityOf`); a node suite runs the node alone. */
  readonly applicationDigest?: string;
  /**
   * The version of every decision feature the project defined (`defineFeatures`, #1703), by id: a feature that changed
   * since makes the suite affected, naming it. Absent in a baseline made before feature versions: its staleness is unknown.
   */
  readonly features?: Readonly<Record<string, string>>;
  /**
   * A node suite only (decision 145): the identity of the node it runs (`targetIdentityOf`) — its code and its bound
   * tools, judges, guardrails and policies, its knowledge bases, the prompt and model identity of its slots, the
   * application's operational configuration. It is not in the suite's policy surface, which a person signs: a change of
   * the system under test moves this and makes the suite affected, and asks no signature (decision 123). A baseline
   * without it is read as changed.
   */
  readonly targetDigest?: string;
}

/** A waiver in force when the section was saved: the ledger record that allowed a loosening. */
export interface BaselineWaiver {
  readonly recordId: string;
  readonly expiresAt: string;
}

/**
 * What a section measured: the cases of its tier, how the run that measured them went, and what it
 * was measured against. A section a later save did not touch keeps its own `surfaces` — its provenance
 * stays honest — and says it waits for a rescore (`pendingRescore`) once those no longer match.
 */
export interface CompactBaselineSection {
  /** `item id → surface hash` of the suite's policy, its judges and this section's cases (#1466). */
  readonly surfaces: Readonly<Record<string, string>>;
  /** What the run was made on besides the surfaces: the dependencies `eval run --affected` compares (#863). */
  readonly runtime?: BaselineRuntime;
  /** The suite's policy or a judge changed after this section was measured: protected CI scores it again. */
  readonly pendingRescore?: true;
  readonly workflow: EvalRunReport["workflow"];
  readonly start: EvalRunReport["start"];
  readonly configHash: EvalRunReport["configHash"];
  readonly runs: EvalRunReport["runs"];
  readonly mode: EvalRunReport["mode"];
  readonly cascade: EvalRunReport["cascade"];
  readonly summary: EvalRunSummary;
  readonly spend: EvalRunSpend;
  /** What it ran on: a later run is warned when its own differs. */
  readonly profile?: EvalRunReport["profile"];
  readonly models?: readonly EvalModelUse[];
  readonly judges?: readonly EvalModelUse[];
  /**
   * The metrics of every case at the last state a signature stood for (or at the first save): the
   * ratchet bounds an unsigned save against these, never against the file it replaces, so noise never compounds.
   */
  readonly anchor: Readonly<Record<string, EvalCaseMetrics>>;
  readonly waivers?: readonly BaselineWaiver[];
  readonly cases: readonly CompactBaselineCase[];
}

/** The two sections a baseline keeps in git: the holdout's state lives in its own store (#1468). */
export interface CompactBaselineSections {
  readonly core?: CompactBaselineSection;
  readonly full?: CompactBaselineSection;
}

/** Compact baseline file written by `agboss eval run --save-baseline`. */
export interface CompactEvalBaseline {
  readonly kind: typeof EVAL_BASELINE_KIND;
  readonly schemaVersion: typeof EVAL_BASELINE_SCHEMA_VERSION;
  readonly suite: EvalRunReport["suite"];
  readonly application: EvalRunReport["application"]["name"];
  readonly target?: EvalRunReport["target"];
  readonly sections: CompactBaselineSections;
}

function verdictSummaryOf(found: EvalCaseReport): string {
  const names = [...new Set(found.runResults.flatMap((r) => r.checks.map((c) => c.check)))];
  const ran = `${String(found.executed)}${found.skipped === 0 ? "" : ` of ${String(found.planned)}`}`;
  if (names.length === 0) return `${String(found.passed)}/${ran} passed`;
  const parts = names.map((check) => {
    const ok = found.runResults.filter((r) =>
      r.checks.some((c) => c.check === check && c.status === CheckStatus.Passed),
    ).length;
    return `${check}: ${String(ok)}/${String(found.executed)} passed`;
  });
  return `${String(found.passed)}/${ran} passed (${parts.join(", ")})`;
}

/** One case of a run as a baseline keeps it. */
export function compactCaseOf(found: EvalCaseReport, target?: string): CompactBaselineCase {
  const seen = caseNodesOf(found, target);
  // the candidate's own spend only: a judge's calls are not what a baseline compares
  const totalSpend = found.runResults.reduce((sum, r) => sum + r.executionUsd, 0);
  const avgSpendUsd =
    found.runResults.length === 0 ? 0 : Number((totalSpend / found.runResults.length).toFixed(6));
  return {
    caseId: found.name,
    caseHash: found.caseHash,
    tier: found.tier ?? EvalTier.Core,
    cohorts: found.cohorts ?? ["*"],
    ...(found.isInvariant === true ? { isInvariant: true } : {}),
    planned: found.planned,
    executed: found.executed,
    passed: found.passed,
    failed: found.failed,
    skipped: found.skipped,
    ...(found.stopReason === undefined ? {} : { stopReason: found.stopReason }),
    passAtK: found.passAtK,
    passHatK: found.passHatK,
    flaky: found.isUnstable,
    avgSpendUsd,
    ...(found.metrics === undefined ? {} : { metrics: rounded(found.metrics) }),
    verdictSummary: verdictSummaryOf(found),
    ...(Object.keys(seen.nodes).length === 0 ? {} : { nodes: seen.nodes }),
    ...(seen.branches.length === 0 ? {} : { branches: seen.branches }),
  };
}

/** Metrics to a precision a diff can hold: a baseline is timestamp-free and stable, never noisy in its digits. */
const rounded = (metrics: EvalCaseMetrics): EvalCaseMetrics => ({
  usd: Number(metrics.usd.toFixed(6)),
  tokens: Math.round(metrics.tokens),
  ...(metrics.latencyMs === undefined ? {} : { latencyMs: Math.round(metrics.latencyMs) }),
  retryRate: Number(metrics.retryRate.toFixed(4)),
});

/** The anchor of cases: their metrics by case id. */
export const anchorOf = (cases: readonly CompactBaselineCase[]): Record<string, EvalCaseMetrics> =>
  Object.fromEntries(
    cases.flatMap((one) => (one.metrics === undefined ? [] : [[one.caseId, one.metrics]])),
  );

/** The text of a baseline file: JSON of a fixed key order, indented for a diff, no timestamp, a final newline. */
export const baselineTextOf = (baseline: CompactEvalBaseline): string =>
  `${JSON.stringify(baseline, null, 2)}\n`;
