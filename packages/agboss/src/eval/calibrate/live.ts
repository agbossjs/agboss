import type { BuiltApplication } from "../../application/create-app.js";
import type { Class } from "../../components/injection.js";
import { checkedJudgeOf } from "../../components/judge-parts.js";
import type { TenantFields } from "../../flow/context/context-values.js";
import { startLine } from "../../flow/runtime/history.js";
import { retrievalsOfTree } from "../../flow/runtime/rag-calls.js";
import { bareRecordOf, ComponentKind } from "../../flow/runtime/records.js";
import { isPassExpected, type JudgeFixture } from "../judge-gate/fixtures.js";
import { pseudonymOf } from "../mine/mine-outputs.js";
import { caseContextValuesOf } from "../run/case-frame.js";
import type { JudgedTurn } from "../run/judge-check.js";
import { judgedArtifactsOf } from "../run/judged-snapshot.js";
import type { EvalRunReport } from "../run/report.js";
import type { SpendMeter } from "../run/spend-meter.js";
import { CheckStatus } from "../suite/checks.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import type { EvalLabel } from "./calibration.js";
import { liveReportInputsOf, type LiveTraceRecord } from "./live-inputs.js";
import {
  judgeOnce,
  liveOutcomeOf,
  verdictKeyOf,
  workflowDepsOf,
  type LiveCalibrationOutcome,
} from "./live-runner.js";
import type { JudgedRun } from "./verdicts.js";

export {
  liveReportInputsOf,
  liveTraceRecordsOf,
  type LiveReportInput,
  type LiveReportInputsRead,
  type LiveTraceRecord,
  type LiveTraceRecordsRead,
} from "./live-inputs.js";
export { CalibrateBudgetExceeded, type LiveCalibrationOutcome } from "./live-runner.js";

/**
 * Live judge-only recalibration (`agboss eval calibrate --judge <J> --live`, #871 AC3, decisions
 * 96 & 107): runs ONLY the targeted `@Judge` on recorded masked inputs (`EvalRunResult.judged`,
 * `JudgeFixture`s, or exported `ExecutionHistoryRecord`s) at `$0` workflow/agent cost, metered
 * against `SpendMeter` and failing closed when judge inputs are absent.
 */

/** Live calibration over `EvalRunReport` (`EvalRunResult.judged`) against human `labels`. */
export async function runLiveReportCalibration(options: {
  readonly built: BuiltApplication;
  readonly judge: Class<object>;
  readonly report: EvalRunReport;
  readonly labels: readonly EvalLabel[];
  readonly meter: SpendMeter;
  readonly suiteMeta?: EvalSuiteMeta;
}): Promise<LiveCalibrationOutcome> {
  const { built, judge, report, labels, meter, suiteMeta } = options;
  const judgeName = checkedJudgeOf("eval calibrate", judge).meta.name;
  const read = liveReportInputsOf(report, suiteMeta);
  if (read.kind === "missing-judged")
    throw new Error(`missing judged snapshots on ${String(read.missing.length)} run(s)`);
  const verdicts = new Map<string, JudgedRun>();
  for (const item of read.items) {
    const deps = workflowDepsOf(built, {
      workflow: report.workflow.name,
      ...(item.judged.finish === undefined ? {} : { finish: item.judged.finish }),
    });
    const artifacts = judgedArtifactsOf(item.judged);
    const turn: JudgedTurn = {
      ...artifacts,
      executionId: item.executionId,
      threadId: `calibrate-${item.caseName}-${String(item.run)}`,
      values: caseContextValuesOf(deps, { tenant: item.tenant, execution: item.execution }),
      toolCallsByTurn: [{ turn: 0, calls: artifacts.toolCalls }],
    };
    const check = await judgeOnce(built, deps, judge, turn, meter, suiteMeta?.modelProvider);
    if (check.status === CheckStatus.Skipped) continue;
    verdicts.set(verdictKeyOf(item.executionId, judgeName), {
      runId: item.runId,
      executionId: item.executionId,
      judge: judgeName,
      passed: check.status === CheckStatus.Passed,
      ...(check.metrics === undefined ? {} : { metrics: check.metrics }),
    });
  }
  return liveOutcomeOf(report.suite, judgeName, verdicts, labels, read.items.length, meter);
}

/** Live calibration over `JudgeFixture`s using each fixture's expected verdict (`isPassExpected`). */
export async function runLiveFixturesCalibration(options: {
  readonly built: BuiltApplication;
  readonly judge: Class<object>;
  readonly fixtures: readonly JudgeFixture[];
  readonly meter: SpendMeter;
  readonly suiteProvider?: Class;
}): Promise<LiveCalibrationOutcome> {
  const { built, judge, fixtures, meter, suiteProvider } = options;
  const judgeName = checkedJudgeOf("eval calibrate", judge).meta.name;
  const verdicts = new Map<string, JudgedRun>();
  const labels: EvalLabel[] = [];
  for (const fixture of fixtures) {
    const deps = workflowDepsOf(built, { finish: fixture.finish });
    const turn: JudgedTurn = {
      executionId: fixture.id,
      threadId: `calibrate-fixture-${fixture.id}`,
      values: caseContextValuesOf(deps, { tenant: fixture.tenant, execution: fixture.execution }),
      finish: bareRecordOf(fixture.finish, ComponentKind.WorkflowFinish),
      output: fixture.output,
      task: fixture.task,
      toolCalls: fixture.toolCalls ?? [],
      toolCallsByTurn: [{ turn: 0, calls: fixture.toolCalls ?? [] }],
      retrievals: fixture.retrievals ?? [],
      history: fixture.history ?? [],
    };
    const check = await judgeOnce(built, deps, judge, turn, meter, suiteProvider);
    labels.push({
      runId: fixture.id,
      executionId: fixture.id,
      judge: judgeName,
      labeler: "fixtures",
      passed: isPassExpected(fixture.kind),
      failureTags: [fixture.kind],
      ...(fixture.note === undefined ? {} : { note: fixture.note }),
    });
    if (check.status === CheckStatus.Skipped) continue;
    verdicts.set(verdictKeyOf(fixture.id, judgeName), {
      runId: fixture.id,
      executionId: fixture.id,
      judge: judgeName,
      passed: check.status === CheckStatus.Passed,
      ...(check.metrics === undefined ? {} : { metrics: check.metrics }),
    });
  }
  return liveOutcomeOf(judgeName, judgeName, verdicts, labels, fixtures.length, meter);
}

const tenantOf = (record: LiveTraceRecord): TenantFields => {
  const { weight } = record.contexts.tenant;
  return {
    ...record.contexts.tenant,
    tenantId: record.tenantId,
    weight: typeof weight === "number" ? weight : 1,
  };
};

/** Live calibration over exported `ExecutionHistoryRecord`s against `labels` (direct or pseudonymized). */
export async function runLiveTracesCalibration(options: {
  readonly built: BuiltApplication;
  readonly judge: Class<object>;
  readonly records: readonly LiveTraceRecord[];
  readonly labels: readonly EvalLabel[];
  readonly meter: SpendMeter;
  readonly suiteProvider?: Class;
}): Promise<LiveCalibrationOutcome> {
  const { built, judge, records, labels, meter, suiteProvider } = options;
  const judgeName = checkedJudgeOf("eval calibrate", judge).meta.name;
  const verdicts = new Map<string, JudgedRun>();
  for (const record of records) {
    const deps = workflowDepsOf(built, {
      workflow: record.workflow.name,
      ...(record.finish === undefined ? {} : { finish: record.finish.name }),
    });
    const retrievals = Array.isArray(record.retrievals)
      ? retrievalsOfTree({ retrievals: record.retrievals, children: record.children })
      : [];
    const turn: JudgedTurn = {
      executionId: record.executionId,
      threadId: record.threadId,
      values: { tenant: tenantOf(record), execution: record.contexts.execution },
      finish: record.finish,
      output: record.output,
      task: startLine(record.start.name, record.input),
      toolCalls: record.toolCalls,
      toolCallsByTurn: [{ turn: 0, calls: record.toolCalls }],
      retrievals,
      history: [],
    };
    const check = await judgeOnce(built, deps, judge, turn, meter, suiteProvider);
    if (check.status === CheckStatus.Skipped) continue;
    const base = {
      judge: judgeName,
      passed: check.status === CheckStatus.Passed,
      ...(check.metrics === undefined ? {} : { metrics: check.metrics }),
    };
    verdicts.set(verdictKeyOf(record.executionId, judgeName), {
      ...base,
      runId: record.executionId,
      executionId: record.executionId,
    });
    const pseudo = pseudonymOf(record.tenantId, record.executionId);
    verdicts.set(verdictKeyOf(pseudo, judgeName), { ...base, runId: pseudo, executionId: pseudo });
  }
  return liveOutcomeOf("production-traces", judgeName, verdicts, labels, records.length, meter);
}
