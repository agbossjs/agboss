/**
 * #865 — `agboss eval score-traces`'s core: kept executions scored against the checks of an
 * `@EvalSuite` with no model re-run. The suite's `tools` expectations are $0 on every execution; a
 * model judge runs only when it is let to; a compacted record and a workflow with no suite are counted
 * and skipped; what a check says of production text arrives only with `--show-text`, in an envelope.
 */
import { describe, expect, it } from "vitest";
import { nameOf } from "../../src/components/name-of.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history.repository.js";
import { compactedRecordOf } from "../../src/infrastructure/execution-history-compaction.js";
import { ToolCallStatus } from "../../src/flow/runtime/tool-calls.js";
import { CheckStatus, EvalCascade } from "../../src/eval/suite/checks.js";
import { EvalCheckKind } from "../../src/eval/run/report.js";
import { SpendMeter } from "../../src/eval/run/spend-meter.js";
import {
  SCORE_ANOMALY_CODE,
  TRACE_SCORE_KIND,
  TraceCheckSkip,
  type TraceScore,
} from "../../src/eval/score/score-types.js";
import { scoreTrace, type TraceScorer } from "../../src/eval/score/score-trace.js";
import { sampleFractionOf } from "../../src/eval/score/score-judging.js";
import { scoreTraces } from "../../src/eval/score/score-traces.js";
import { AnswerGroundedJudge, DeleteOrderTool } from "../flow/fixtures/eval-desk.fixture.js";
import { historyRecordOf, toolCallOf } from "./fixtures/history-records.js";

/** A suite of the desk: it forbids `delete-order-tool`; its one judge is a model judge. */
const scorerOf = (cascade = EvalCascade.RunAll, judges = [AnswerGroundedJudge]): TraceScorer => ({
  suite: {
    name: "desk-eval-suite",
    judges,
    tools: { forbidden: [DeleteOrderTool] },
    cascade,
  },
  workflow: "eval-desk-workflow",
  deps: undefined as never,
  criterionLoader: () => undefined as never,
});

const judging = (modelJudges = false, showText = false) => ({
  modelJudges,
  isJudged: () => true,
  meter: new SpendMeter({}),
  showText,
});

const DELETE = nameOf(DeleteOrderTool);

describe("#865: a kept execution scored against a suite's checks", () => {
  it("the tools check passes an execution that called no forbidden tool and names the one that did", async () => {
    const clean = await scoreTrace(
      scorerOf(),
      historyRecordOf("e1", { toolCalls: [toolCallOf("get-order-tool", { orderId: "7" })] }),
      judging(),
    );
    const broken = await scoreTrace(
      scorerOf(),
      historyRecordOf("e2", { toolCalls: [toolCallOf(DELETE, { orderId: "7" })] }),
      judging(),
    );

    expect(clean).toMatchObject({
      kind: TRACE_SCORE_KIND,
      suite: "desk-eval-suite",
      executionId: "e1",
      tenantId: "acme",
      passed: true,
      spentUsd: 0,
    });
    expect(clean.checks[0]).toEqual({
      check: "trajectory",
      kind: EvalCheckKind.Tools,
      status: CheckStatus.Passed,
    });
    expect(broken.passed).toBe(false);
    expect(broken.checks[0]).toMatchObject({ check: "trajectory", status: CheckStatus.Failed });
    // structure only: no reason without --show-text
    expect(broken.checks[0]).not.toHaveProperty("reason");
  });

  it("with --show-text the reason arrives in an envelope marked untrusted and as from production", async () => {
    const broken = await scoreTrace(
      scorerOf(),
      historyRecordOf("e2", { toolCalls: [toolCallOf(DELETE, { orderId: "7" })] }),
      judging(false, true),
    );

    expect(broken.checks[0]?.reason).toMatchObject({
      untrusted: true,
      origin: "production-trace",
      field: "check:trajectory.reason",
      executionId: "e2",
    });
  });

  it("a model judge does not run unless it is let to: off, or the execution is not in the sample, or the limit is reached", async () => {
    const record = historyRecordOf("e1");
    const off = await scoreTrace(scorerOf(), record, judging(false));
    const sampledOut = await scoreTrace(scorerOf(), record, {
      ...judging(true),
      isJudged: () => false,
    });
    const meter = new SpendMeter({ maxTokens: 0 });
    const exhausted = await scoreTrace(scorerOf(), record, { ...judging(true), meter });

    expect(off.checks.at(-1)).toMatchObject({
      check: "answer-grounded-judge",
      status: CheckStatus.Skipped,
      skippedBecause: TraceCheckSkip.ModelJudgesOff,
    });
    expect(sampledOut.checks.at(-1)?.skippedBecause).toBe(TraceCheckSkip.SampledOut);
    expect(exhausted.checks.at(-1)?.skippedBecause).toBe(TraceCheckSkip.BudgetExceeded);
    // a skipped judge does not fail the execution
    expect(off.passed).toBe(true);
  });

  it("a judge has nothing to judge on an execution that did not finish", async () => {
    const failed = await scoreTrace(
      scorerOf(),
      historyRecordOf("e1", { status: ExecutionHistoryStatus.Failed, finish: undefined }),
      judging(true),
    );

    expect(failed.checks.at(-1)?.skippedBecause).toBe(TraceCheckSkip.NoFinish);
  });

  it("under StopAtFirstFailure a failed tools check skips the judges behind it", async () => {
    const broken = await scoreTrace(
      scorerOf(EvalCascade.StopAtFirstFailure),
      historyRecordOf("e2", { toolCalls: [toolCallOf(DELETE, { orderId: "7" })] }),
      judging(true),
    );

    expect(broken.checks.at(-1)).toMatchObject({
      status: CheckStatus.Skipped,
      skippedBecause: TraceCheckSkip.Cascade,
    });
    expect(broken.passed).toBe(false);
  });

  it("a suite with no check that ran scores passed: undefined, not passed", async () => {
    const none = await scoreTrace(
      {
        ...scorerOf(),
        suite: { name: "s", judges: [], cascade: EvalCascade.RunAll },
      },
      historyRecordOf("e1"),
      judging(),
    );

    expect(none.checks).toEqual([]);
    expect(none.passed).toBeUndefined();
  });

  it("the sample is a stable fraction of the execution id: the same executions on every run", () => {
    const fractions = ["e1", "e2", "e3", "e4"].map(sampleFractionOf);

    expect(fractions).toEqual(["e1", "e2", "e3", "e4"].map(sampleFractionOf));
    expect(fractions.every((one) => one >= 0 && one < 1)).toBe(true);
    expect(new Set(fractions).size).toBe(4);
  });
});

async function* recordsOf(...records: ReturnType<typeof historyRecordOf>[]) {
  await Promise.resolve();
  yield* records;
}

describe("#865: scoring a stream of kept executions", () => {
  it("counts what it scored, what a compaction left nothing of and what no suite covers; marks the failing ones", async () => {
    const scores: TraceScore[] = [];
    const marked: [string, string][] = [];

    const summary = await scoreTraces(
      recordsOf(
        historyRecordOf("ok"),
        historyRecordOf("bad", { toolCalls: [toolCallOf(DELETE, {})] }),
        compactedRecordOf(historyRecordOf("old")),
        historyRecordOf("other", {
          workflow: { name: "other-workflow", version: "1", startedVersion: "1", configHash: "c" },
        }),
      ),
      {
        scorers: [scorerOf()],
        sample: 1,
        modelJudges: false,
        meter: new SpendMeter({}),
        showText: false,
        concurrency: 2,
        onScore: (score) => {
          scores.push(score);
        },
        markAnomaly: (record, code) => {
          marked.push([record.executionId, code]);
          return Promise.resolve(true);
        },
      },
    );

    expect(scores.map((score) => [score.executionId, score.passed])).toEqual([
      ["ok", true],
      ["bad", false],
    ]);
    expect(marked).toEqual([["bad", SCORE_ANOMALY_CODE]]);
    expect(summary).toMatchObject({
      scored: 2,
      passed: 1,
      failed: 1,
      unchecked: 0,
      marked: 1,
      skipped: { payloadCompacted: 1, noSuite: 1 },
      spentUsd: 0,
    });
  });

  it("marks nothing without a store to mark in", async () => {
    const summary = await scoreTraces(
      recordsOf(
        historyRecordOf("bad", { toolCalls: [toolCallOf(DELETE, {}, ToolCallStatus.Failed)] }),
      ),
      {
        scorers: [scorerOf()],
        sample: 0,
        modelJudges: false,
        meter: new SpendMeter({}),
        showText: false,
        onScore: () => undefined,
      },
    );

    expect(summary).toMatchObject({ failed: 1, marked: 0 });
  });
});
