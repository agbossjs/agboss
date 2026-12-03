/**
 * #864: what a case cost and how it went, per executed run: the numbers a baseline keeps.
 */
import { describe, expect, it } from "vitest";
import { caseMetricsOf, isRetried, latencyOf } from "../../src/eval/run/case-metrics.js";
import type { EvalRunResult } from "../../src/eval/run/report.js";
import type {
  EvalChildTrace,
  EvalExecutionTrace,
  EvalStepTrace,
  EvalToolCallTrace,
} from "../../src/eval/run/trace.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { ToolCallStatus } from "../../src/flow/runtime/tool-calls.js";
import { ChildExecutionStatus } from "../../src/flow/runtime/child-records.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { usd } from "../../src/units/index.js";

const step = (over: Partial<EvalStepTrace> & { readonly ms?: number } = {}): EvalStepTrace => {
  const { ms = 100, ...rest } = over;
  return {
    component: "c",
    kind: ComponentKind.Agent,
    nodeId: "n",
    visitNumber: 1,
    copyNumber: 0,
    inputHash: "h",
    validationAttempts: 0,
    modelCalls: [],
    toolCalls: [],
    guardrailDecisions: [],
    judgeVerdicts: [],
    spentUsd: usd(0),
    startedAt: new Date(1000),
    endedAt: new Date(1000 + ms),
    ...rest,
  };
};

const toolCall = (validationAttempts: number): EvalToolCallTrace => ({
  tool: "t",
  status: ToolCallStatus.Succeeded,
  input: {},
  isResultTruncated: false,
  validationAttempts,
  startedAt: new Date(0),
  endedAt: new Date(0),
});

const childOf = (steps: readonly EvalStepTrace[]): EvalChildTrace => ({
  executionId: "c",
  path: [],
  steps,
  handledErrors: [],
  pauses: [],
  compensations: [],
  children: [],
  workflow: "w",
  status: ChildExecutionStatus.Finished,
  launchedBy: "n",
});

const traceOf = (
  steps: readonly EvalStepTrace[],
  children: EvalExecutionTrace["children"] = [],
): EvalExecutionTrace => ({
  executionId: "e",
  path: [],
  steps,
  handledErrors: [],
  pauses: [],
  compensations: [],
  children,
  status: ExecutionStatus.Finished,
});

const resultOf = (over: Partial<EvalRunResult> = {}): EvalRunResult => ({
  run: 1,
  threadId: "t",
  passed: true,
  checks: [],
  executionUsd: usd(1),
  judgeUsd: usd(5),
  totalUsd: usd(6),
  ...over,
});

describe("#864: case metrics", () => {
  it("a case that ran nothing has none", () => {
    expect(caseMetricsOf([])).toBeUndefined();
  });

  it("the means per executed run: the candidate's own cost and tokens, never a judge's", () => {
    const metrics = caseMetricsOf([
      resultOf({ executionUsd: usd(1), executionTokens: 100 }),
      resultOf({ executionUsd: usd(3), executionTokens: 300 }),
    ]);

    expect(metrics).toEqual({ usd: 2, tokens: 200, retryRate: 0 });
  });

  it("latency is the time of the steps, a child's included; none without a trace", () => {
    const trace = traceOf([step({ ms: 100 }), step({ ms: 200 })], [childOf([step({ ms: 50 })])]);

    expect(latencyOf(trace)).toBe(350);
    expect(latencyOf(undefined)).toBeUndefined();
    expect(caseMetricsOf([resultOf({ trace }), resultOf()])?.latencyMs).toBe(350);
  });

  it("a run is retried when an answer or a tool's arguments failed validation", () => {
    const toolRetried = step({ toolCalls: [toolCall(2)] });

    expect(isRetried(traceOf([step()]))).toBe(false);
    expect(isRetried(traceOf([step({ validationAttempts: 1 })]))).toBe(true);
    expect(isRetried(traceOf([toolRetried]))).toBe(true);
    expect(isRetried(undefined)).toBe(false);
    expect(
      caseMetricsOf([
        resultOf({ trace: traceOf([toolRetried]) }),
        resultOf({ trace: traceOf([step()]) }),
      ])?.retryRate,
    ).toBe(0.5);
  });
});
