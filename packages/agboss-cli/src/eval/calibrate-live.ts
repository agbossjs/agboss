import type { Class } from "@agboss/core";
import {
  CalibrateBudgetExceeded,
  checkEvalSuite,
  checkedJudgeOf,
  liveReportInputsOf,
  loadEvalSuites,
  runLiveFixturesCalibration,
  runLiveReportCalibration,
  runLiveTracesCalibration,
  SpendMeter,
  type EvalSuiteMeta,
  type LiveCalibrationOutcome,
} from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import { loadOptions, type CommandContext, type CommandOutcome } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { readFixturesFile, readLabelsSource, readLiveTracesFile } from "./calibrate-files.js";
import { calibrationLines } from "./calibration-lines.js";
import { printable } from "./judge-fixtures-files.js";
import { readRunArtifact } from "./run-artifact.js";
import { buildOf } from "./run-shared.js";

/**
 * Live judge-only recalibration (`agboss eval calibrate --judge <J> --live`, #871 AC3, decisions
 * 96 & 107): runs ONLY the targeted `@Judge` (honoring `--profile` overrides) against saved masked
 * inputs at `$0` agent cost, metered by `SpendMeter` and failing closed when inputs are absent.
 */

export type LiveSource =
  | { readonly kind: "report"; readonly file: string; readonly labels: string | undefined }
  | { readonly kind: "fixtures"; readonly file: string }
  | { readonly kind: "traces"; readonly file: string; readonly labels: string | undefined };

/** Reads and validates inputs BEFORE loading or building the application: a refusal costs $0. */
function prepareSource(context: CommandContext, source: LiveSource) {
  switch (source.kind) {
    case "report": {
      const report = readRunArtifact(context, source.file);
      const checked = liveReportInputsOf(report);
      if (checked.kind === "missing-judged") {
        const sample = checked.missing
          .slice(0, 3)
          .map((one) => `${one.caseName}#${String(one.run)}`)
          .join(", ");
        throw new CliError(
          "eval-blocked",
          "eval.calibrate-no-judged",
          `${String(checked.missing.length)} run(s) kept no judged snapshot (${sample}): re-run the suite with --report to capture judge inputs`,
        );
      }
      const labelsFile = source.labels ?? `eval/labels/${report.suite}.jsonl`;
      return {
        kind: "report" as const,
        reportFile: source.file,
        labelsFile,
        report,
        labels: readLabelsSource(context, labelsFile),
      };
    }
    case "fixtures":
      return {
        kind: "fixtures" as const,
        fixturesFile: source.file,
        fixtures: readFixturesFile(context, source.file),
      };
    case "traces": {
      if (source.labels === undefined)
        throw usageError(
          "eval calibrate",
          "usage.option-missing",
          "option --labels <file-or-dir> is required with --traces --live",
        );
      return {
        kind: "traces" as const,
        tracesFile: source.file,
        labelsFile: source.labels,
        records: readLiveTracesFile(context, source.file),
        labels: readLabelsSource(context, source.labels),
      };
    }
  }
}

/** Finds the named `@Judge` (model or code) and matching suite metadata in the application. */
async function judgeAndSuiteOf(
  context: CommandContext,
  application: Class,
  judgeName: string,
  suiteName: string | undefined,
) {
  const suites = await loadEvalSuites(application, loadOptions(context));
  let judge: Class<object> | undefined;
  let suiteMeta: EvalSuiteMeta | undefined;
  let suiteProvider: Class | undefined;
  for (const found of suites) {
    const meta = checkEvalSuite(application, found.suite);
    if (found.name === suiteName) suiteMeta = meta;
    for (const candidate of [...meta.judges, ...meta.cases.flatMap((c) => c.judges ?? [])])
      if (checkedJudgeOf("eval calibrate", candidate).meta.name === judgeName) {
        judge = candidate;
        suiteProvider = meta.modelProvider;
      }
  }
  if (judge === undefined)
    throw usageError(
      "eval calibrate",
      "usage.option-value",
      `no judge named "${printable(judgeName)}" in an eval suite of the application`,
    );
  return { judge, suiteMeta, suiteProvider };
}

/** Runs the targeted judge live against `prepared` within `meter`. */
async function executeLive(
  built: Awaited<ReturnType<typeof buildOf>>,
  judge: Class<object>,
  prepared: ReturnType<typeof prepareSource>,
  meter: SpendMeter,
  found: Awaited<ReturnType<typeof judgeAndSuiteOf>>,
): Promise<LiveCalibrationOutcome> {
  try {
    switch (prepared.kind) {
      case "report":
        return await runLiveReportCalibration({
          built,
          judge,
          report: prepared.report,
          labels: prepared.labels,
          meter,
          ...(found.suiteMeta === undefined ? {} : { suiteMeta: found.suiteMeta }),
        });
      case "fixtures":
        return await runLiveFixturesCalibration({
          built,
          judge,
          fixtures: prepared.fixtures,
          meter,
          ...(found.suiteProvider === undefined ? {} : { suiteProvider: found.suiteProvider }),
        });
      case "traces":
        return await runLiveTracesCalibration({
          built,
          judge,
          records: prepared.records,
          labels: prepared.labels,
          meter,
          ...(found.suiteProvider === undefined ? {} : { suiteProvider: found.suiteProvider }),
        });
    }
  } catch (error) {
    if (error instanceof CalibrateBudgetExceeded)
      throw new CliError(
        "eval-blocked",
        "eval.budget-exceeded",
        "the limit of the live calibration was reached",
      );
    throw error;
  }
}

export async function runLiveCalibrate(
  context: CommandContext,
  options: { readonly judgeName: string; readonly source: LiveSource; readonly meter: SpendMeter },
): Promise<CommandOutcome> {
  const prepared = prepareSource(context, options.source);
  const loaded = await loadCliApplication(context);
  const suiteName = prepared.kind === "report" ? prepared.report.suite : undefined;
  const found = await judgeAndSuiteOf(context, loaded.application, options.judgeName, suiteName);
  const built = await buildOf(context, loaded.application, undefined);
  try {
    const out = await executeLive(built, found.judge, prepared, options.meter, found);
    const labelRef = prepared.kind === "fixtures" ? prepared.fixturesFile : prepared.labelsFile;
    context.say(
      `live judge ${printable(options.judgeName)}: ${String(out.evaluated)} evaluated (spent $${out.spent.spentUsd.toFixed(4)}, ${String(out.spent.spentTokens)} tokens; $0 agent cost)`,
    );
    for (const line of calibrationLines(out.calibration, labelRef)) context.say(line);
    const fileFields =
      prepared.kind === "report"
        ? { reportFile: prepared.reportFile, labelsFile: prepared.labelsFile }
        : prepared.kind === "fixtures"
          ? { fixturesFile: prepared.fixturesFile }
          : { tracesFile: prepared.tracesFile, labelsFile: prepared.labelsFile };
    return {
      result: {
        live: true,
        judge: options.judgeName,
        evaluated: out.evaluated,
        spent: out.spent,
        ...fileFields,
        ...out.calibration,
      },
    };
  } finally {
    await built.app.close();
  }
}
