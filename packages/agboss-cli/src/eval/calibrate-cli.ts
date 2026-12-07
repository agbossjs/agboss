import { calibrateJudges, calibrateTraceScores, SpendMeter } from "@agboss/core/internal";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { labelsInvalid, readLabelsSource, readTraceScoresFile } from "./calibrate-files.js";
import { runLiveCalibrate, type LiveSource } from "./calibrate-live.js";
import { calibrationLines } from "./calibration-lines.js";
import { readRunArtifact } from "./run-artifact.js";
import { maxSpendOf, maxTokensOf } from "./run-options.js";

/**
 * `agboss eval calibrate` (#396 PR 4, #871 AC3, decisions 69, 96 & 107) — three modes:
 * 1. `--report <run.json> [--labels <file-or-dir>]` (offline saved run artifact, $0);
 * 2. `--traces <score-traces.jsonl> [--labels <file-or-dir>]` (offline production traces +
 *    `mine-traces --export-judge-labels`, $0);
 * 3. `--judge <Judge> --live (--report | --fixtures | --traces) [--labels <file-or-dir>]
 *    [--max-spend <usd>] [--max-tokens <n>] [--profile <list>]` ($0-agent judge-only recalibration).
 */

const usage = (code: string, message: string) => usageError("eval calibrate", code, message);

type ParsedMode =
  | {
      readonly mode: "live";
      readonly judgeName: string;
      readonly source: LiveSource;
      readonly maxSpendUsd: ReturnType<typeof maxSpendOf>;
      readonly maxTokens: number | undefined;
    }
  | {
      readonly mode: "offline-report";
      readonly file: string;
      readonly labels: string | undefined;
      readonly judge: string | undefined;
    }
  | {
      readonly mode: "offline-traces";
      readonly file: string;
      readonly labels: string | undefined;
      readonly judge: string | undefined;
    };

function sourceOf(
  report: string | undefined,
  traces: string | undefined,
  fixtures: string | undefined,
  labels: string | undefined,
): LiveSource {
  const count = [report, traces, fixtures].filter((one) => one !== undefined).length;
  if (count > 1)
    throw usage("usage.option-value", "give only one of --report, --traces, or --fixtures");
  if (report !== undefined) return { kind: "report", file: report, labels };
  if (fixtures !== undefined) return { kind: "fixtures", file: fixtures };
  if (traces !== undefined) return { kind: "traces", file: traces, labels };
  throw usage(
    "usage.option-missing",
    "name a source: --report <run.json>, --traces <score-traces.jsonl>, or --fixtures <path> (with --live)",
  );
}

/** Reads and validates the source selector and mode flags before any file or application is touched. */
function parsedOptionsOf(context: CommandContext): ParsedMode {
  const report = textOption(context.values, "report");
  const traces = textOption(context.values, "traces");
  const fixtures = textOption(context.values, "fixtures");
  const labels = textOption(context.values, "labels");
  const judge = textOption(context.values, "judge");
  const isLive = flagOption(context.values, "live");
  const maxSpendUsd = maxSpendOf(context);
  const maxTokens = maxTokensOf(context);
  const source = sourceOf(report, traces, fixtures, labels);
  if (isLive) {
    if (judge === undefined)
      throw usage("usage.option-missing", "option --live requires --judge <Judge>");
    if (fixtures !== undefined && labels !== undefined)
      throw usage(
        "usage.option-value",
        "option --fixtures already carries expected verdicts: omit --labels",
      );
    return { mode: "live", judgeName: judge, source, maxSpendUsd, maxTokens };
  }
  if (source.kind === "fixtures")
    throw usage("usage.option-value", "option --fixtures requires --live --judge <Judge>");
  return source.kind === "report"
    ? { mode: "offline-report", file: source.file, labels, judge }
    : { mode: "offline-traces", file: source.file, labels, judge };
}

function offlineReport(
  context: CommandContext,
  reportFile: string,
  givenLabels: string | undefined,
  judge: string | undefined,
): CommandOutcome {
  const report = readRunArtifact(context, reportFile);
  const labelsFile = givenLabels ?? `eval/labels/${report.suite}.jsonl`;
  const calibrated = calibrateJudges(report, readLabelsSource(context, labelsFile), judge);
  if (calibrated.kind === "invalid") throw labelsInvalid(labelsFile, calibrated.reason);
  const { calibration } = calibrated;
  for (const line of calibrationLines(calibration, labelsFile)) context.say(line);
  return { result: { reportFile, labelsFile, ...calibration } };
}

function offlineTraces(
  context: CommandContext,
  tracesFile: string,
  givenLabels: string | undefined,
  judge: string | undefined,
): CommandOutcome {
  const scores = readTraceScoresFile(context, tracesFile);
  const suites = new Set(scores.map((one) => one.suite));
  const onlySuite = suites.size === 1 ? [...suites][0] : undefined;
  const labelsFile =
    givenLabels ?? (onlySuite === undefined ? undefined : `eval/labels/${onlySuite}.jsonl`);
  if (labelsFile === undefined)
    throw usage(
      "usage.option-missing",
      "option --labels <file-or-dir> is required when --traces does not belong to a single suite",
    );
  const { calibration } = calibrateTraceScores(
    scores,
    readLabelsSource(context, labelsFile),
    judge,
  );
  for (const line of calibrationLines(calibration, labelsFile)) context.say(line);
  return { result: { tracesFile, labelsFile, ...calibration } };
}

export async function evalCalibrateCommand(context: CommandContext): Promise<CommandOutcome> {
  const parsed = parsedOptionsOf(context);
  switch (parsed.mode) {
    case "live":
      return runLiveCalibrate(context, {
        judgeName: parsed.judgeName,
        source: parsed.source,
        meter: new SpendMeter({ maxSpendUsd: parsed.maxSpendUsd, maxTokens: parsed.maxTokens }),
      });
    case "offline-traces":
      return offlineTraces(context, parsed.file, parsed.labels, parsed.judge);
    case "offline-report":
      return offlineReport(context, parsed.file, parsed.labels, parsed.judge);
  }
}
