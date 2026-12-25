import type { ErrorRecord } from "../../src/core/error-record.js";
import { CostSource, CostReport } from "../../src/finops/usage.js";
import type { StepRecord } from "../../src/flow/context/execution-context.js";
import { bareRecordOf, ComponentKind } from "../../src/flow/runtime/records.js";
import type { ExecutionStepRecord } from "../../src/flow/runtime/step-records.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import type { ReflectionRecorder } from "../../src/reflection/recorder.js";
import type { EndedRunFacts, ReflectionSettings } from "../../src/reflection/run-facts.js";
import { usd } from "../../src/units/index.js";

/** Facts of an ended run and the steps it is made of, for the reflection tests (#1664). */

const START = new Date(Date.UTC(2026, 11, 23, 10, 20, 0));

export const SETTINGS: ReflectionSettings = {
  bucketWidthMs: 3_600_000,
  rollupTtlMs: 30 * 86_400_000,
  anomalyTtlMs: 14 * 86_400_000,
  anomalyReservoirPerBucket: 25,
  stalledPauseAfterMs: 86_400_000,
  repeatAfterMs: 600_000,
};

export const errorOf = (code: string): ErrorRecord => ({
  name: "LimitError",
  code,
  lineage: [code],
  message: "no text of a person",
});

/** One visit of `node` that took `ms`, with what it spent. */
export function visit(
  node: string,
  ms: number,
  more: Partial<ExecutionStepRecord> & {
    tokens?: readonly [number, number, number];
    usd?: number;
  } = {},
): ExecutionStepRecord {
  const { tokens = [0, 0, 0], usd: cost = 0, ...rest } = more;
  const step: StepRecord = {
    component: bareRecordOf(node, ComponentKind.Agent),
    nodeId: node,
    visitNumber: 1,
    idempotencyKey: `e:${node}:1`,
    callId: undefined,
    itemIndex: undefined,
    copyNumber: 1,
    toolLoopIteration: undefined,
    validationAttempts: 0,
  };
  return {
    step,
    inputHash: "h",
    judgeVerdicts: [],
    guardrailDecisions: [],
    spend: CostReport.fromUsage(
      tokens[0] + tokens[1] + cost === 0
        ? []
        : [
            {
              caller: node,
              model: "m",
              provider: "p",
              costUsd: usd(cost),
              costSource: CostSource.Api,
              inputTokens: tokens[0],
              outputTokens: tokens[1],
              cacheReadTokens: tokens[2],
              cacheWriteTokens: 0,
            },
          ],
    ),
    startedAt: START.toISOString(),
    endedAt: new Date(START.getTime() + ms).toISOString(),
    ...rest,
  };
}

/** A run that finished in `durationMs` after the visits `steps`; `more` changes any fact. */
export function runOf(
  steps: readonly ExecutionStepRecord[],
  more: Partial<EndedRunFacts> = {},
): EndedRunFacts {
  const durationMs = more.durationMs ?? 1500;
  return {
    tenantId: "acme",
    executionId: "run-1",
    threadId: "thread-1",
    ownerId: "ann",
    workflow: "support",
    buildId: "build-1",
    profile: "default",
    isShadowDryRun: false,
    status: ExecutionHistoryStatus.Finished,
    startedAt: START,
    endedAt: new Date(START.getTime() + durationMs),
    durationMs,
    steps,
    path: steps.map((one) => one.step.nodeId),
    spend: CostReport.sum(steps.map((one) => one.spend)),
    ...more,
  };
}

/** Records an ended run and waits until its rollup is written. */
export async function recordNow(recorder: ReflectionRecorder, run: EndedRunFacts): Promise<void> {
  recorder.recordEnded(run);
  await recorder.flush();
}
