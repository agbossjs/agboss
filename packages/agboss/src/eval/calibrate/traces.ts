import { z } from "zod";
import { pseudonymOf } from "../mine/mine-outputs.js";
import { EvalCheckKind } from "../run/report.js";
import { TRACE_SCORE_KIND, TRACE_SCORE_SCHEMA_VERSION } from "../score/score-types.js";
import { CheckStatus } from "../suite/checks.js";
import { calibrateMatched } from "./calibrate.js";
import type { EvalCalibration, EvalLabel } from "./calibration.js";
import type { JudgedRun, MatchedLabel } from "./verdicts.js";

/**
 * Production trace calibration (`agboss eval calibrate --traces <score-traces.jsonl> --labels <file-or-dir>`,
 * #871 AC3, #1030): matches `score-traces` judge verdicts against both standard `EvalLabel`s (by
 * `executionId`) and `mine-traces --export-judge-labels` disagreements (by `pseudonymOf(tenantId, executionId)`)
 * with zero unmatched drops.
 */

/** The fields of a `score-traces` line needed for calibration (`TraceScore` satisfies this). */
export interface TraceScoreEntry {
  readonly kind: typeof TRACE_SCORE_KIND;
  readonly schemaVersion: typeof TRACE_SCORE_SCHEMA_VERSION;
  readonly suite: string;
  readonly tenantId: string;
  readonly executionId: string;
  readonly workflow: string;
  readonly checks: readonly {
    readonly check: string;
    readonly kind: EvalCheckKind;
    readonly status: CheckStatus;
  }[];
}

/** What reading a `score-traces` JSONL file produced. */
export type TraceScoresRead =
  | { readonly kind: "read"; readonly scores: readonly TraceScoreEntry[] }
  | { readonly kind: "invalid"; readonly line: number; readonly reason: string };

const text = z.string().min(1);

const TraceCheckSchema = z.looseObject({
  check: text,
  kind: z.enum(EvalCheckKind),
  status: z.enum(CheckStatus),
});

const TraceScoreSchema: z.ZodType<TraceScoreEntry> = z.looseObject({
  kind: z.literal(TRACE_SCORE_KIND),
  schemaVersion: z.literal(TRACE_SCORE_SCHEMA_VERSION),
  suite: text,
  tenantId: text,
  executionId: text,
  workflow: text,
  checks: z.array(TraceCheckSchema),
});

/** Parses a `score-traces` JSONL file line by line; refuses malformed or foreign lines. */
export function traceScoresOf(content: string): TraceScoresRead {
  const scores: TraceScoreEntry[] = [];
  const lines = content.split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    if (raw.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return { kind: "invalid", line, reason: "not JSON" };
    }
    const parsed = TraceScoreSchema.safeParse(value);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      const field = issue?.path.join(".") ?? "";
      return {
        kind: "invalid",
        line,
        reason:
          issue === undefined
            ? "not a trace score"
            : field === ""
              ? issue.message
              : `${field}: ${issue.message}`,
      };
    }
    scores.push(parsed.data);
  }
  return { kind: "read", scores };
}

const keyOf = (id: string, judge: string): string => JSON.stringify([id, judge]);

/** Indexes non-skipped judge verdicts from `scores` under both `executionId` and `pseudonymOf(tenantId, executionId)`. */
function verdictIndexOf(scores: readonly TraceScoreEntry[]) {
  const verdicts = new Map<string, JudgedRun>();
  const judges = new Set<string>();
  const suites = new Set<string>();
  for (const score of scores) {
    suites.add(score.suite);
    const pseudo = pseudonymOf(score.tenantId, score.executionId);
    for (const check of score.checks) {
      if (check.kind !== EvalCheckKind.Judge || check.status === CheckStatus.Skipped) continue;
      judges.add(check.check);
      const passed = check.status === CheckStatus.Passed;
      const direct: JudgedRun = {
        runId: score.executionId,
        executionId: score.executionId,
        judge: check.check,
        passed,
      };
      verdicts.set(keyOf(score.executionId, check.check), direct);
      verdicts.set(keyOf(pseudo, check.check), {
        runId: pseudo,
        executionId: pseudo,
        judge: check.check,
        passed,
      });
    }
  }
  const suite = suites.size === 1 ? ([...suites][0] ?? "production-traces") : "production-traces";
  return { verdicts, judges: [...judges], suite };
}

/** Calibrates `scores` against `labels` (standard `EvalLabel`s or `mine-traces` disagreements). */
export function calibrateTraceScores(
  scores: readonly TraceScoreEntry[],
  labels: readonly EvalLabel[],
  filterJudge?: string,
): { readonly kind: "calibrated"; readonly calibration: EvalCalibration } {
  const index = verdictIndexOf(scores);
  const matched: MatchedLabel[] = [];
  let unmatched = 0;
  for (const label of labels) {
    const verdict = index.verdicts.get(keyOf(label.executionId, label.judge));
    if (verdict === undefined) unmatched += 1;
    else matched.push({ label, verdict });
  }
  return {
    kind: "calibrated",
    calibration: calibrateMatched(
      index.suite,
      labels.length,
      { matched, unmatched, judges: index.judges },
      filterJudge,
    ),
  };
}
