import { createHash } from "node:crypto";
import type { Class } from "../../components/injection.js";
import { isCodeJudge, type JudgeRecord } from "../../components/judge-decorators.js";
import { checkedJudgeOf } from "../../components/judge-parts.js";
import { nameOf } from "../../components/name-of.js";
import type { TenantFields } from "../../flow/context/context-values.js";
import { startLine } from "../../flow/runtime/history.js";
import { retrievalsOfTree } from "../../flow/runtime/rag-calls.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../../infrastructure/execution-history.repository.js";
import { CheckStatus } from "../suite/checks.js";
import { runJudgeCheck, type JudgedTurn } from "../run/judge-check.js";
import { EvalCheckKind } from "../run/report.js";
import type { SpendMeter } from "../run/spend-meter.js";
import { TraceCheckSkip, type TraceCheckScore } from "./score-types.js";
import type { TraceScorer } from "./score-trace.js";

/**
 * The judges of a suite on a kept execution (#865): a code judge is $0 and always runs; a model judge
 * runs only when the scoring lets model judges run, the execution is in the sample, and the spend
 * meter has room. A judge reads the record as it is kept — its task line and output already masked.
 */

/** What a scoring lets a trace's model judges do. */
export interface TraceJudging {
  /** Whether model judges may run at all: they are verified by the Judge Gate and a spend limit is set. */
  readonly modelJudges: boolean;
  /** Whether a model judge may run on this execution: the sample. */
  readonly isJudged: (executionId: string) => boolean;
  readonly meter: SpendMeter;
  /** Show why a check failed, in an envelope (`--show-text`). */
  readonly showText: boolean;
}

/** The fraction of `[0, 1)` an execution id falls at: stable, so a rerun samples the same executions. */
export const sampleFractionOf = (executionId: string): number =>
  Number.parseInt(createHash("sha256").update(executionId).digest("hex").slice(0, 8), 16) /
  0x1_0000_0000;

const tenantOf = (record: ExecutionHistoryRecord): TenantFields => {
  const { weight } = record.contexts.tenant;
  return {
    ...record.contexts.tenant,
    tenantId: record.tenantId,
    weight: typeof weight === "number" ? weight : 1,
  };
};

/** The record as a judge reads it: the stored task line and output (already masked), the tool calls, every search of the tree. */
export const traceJudgedTurnOf = (record: ExecutionHistoryRecord): JudgedTurn => ({
  executionId: record.executionId,
  threadId: record.threadId,
  values: { tenant: tenantOf(record), execution: record.contexts.execution },
  finish: record.finish,
  output: record.output,
  task: startLine(record.start.name, record.input),
  toolCalls: record.toolCalls,
  toolCallsByTurn: [{ turn: 0, calls: record.toolCalls }],
  retrievals: retrievalsOfTree(record),
  history: [],
});

/** Why a check does not run on a trace, in the envelope `--show-text` asks for. */
export const reasonOf = (
  record: ExecutionHistoryRecord,
  check: string,
  reason: string | undefined,
  showText: boolean,
): Pick<TraceCheckScore, "reason"> =>
  showText && reason !== undefined
    ? {
        reason: {
          untrusted: true,
          origin: "production-trace",
          field: `check:${check}.reason`,
          executionId: record.executionId,
          text: reason,
        },
      }
    : {};

/** Why a judge does not run on the execution; `undefined`: it runs. */
function skipOf(
  meta: JudgeRecord,
  record: ExecutionHistoryRecord,
  judging: TraceJudging,
): TraceCheckSkip | undefined {
  if (record.status !== ExecutionHistoryStatus.Finished || record.finish === undefined)
    return TraceCheckSkip.NoFinish;
  if (isCodeJudge(meta)) return undefined;
  if (!judging.modelJudges) return TraceCheckSkip.ModelJudgesOff;
  if (!judging.isJudged(record.executionId)) return TraceCheckSkip.SampledOut;
  return judging.meter.isExceeded() ? TraceCheckSkip.BudgetExceeded : undefined;
}

/** One judge of the suite on the execution, and the tokens it used. */
export async function judgeCheckOf(
  scorer: TraceScorer,
  judge: Class<object>,
  record: ExecutionHistoryRecord,
  judging: TraceJudging,
): Promise<{ readonly score: TraceCheckScore; readonly spentTokens: number }> {
  const { meta } = checkedJudgeOf("score-traces judge", judge);
  const skippedBecause = skipOf(meta, record, judging);
  if (skippedBecause !== undefined)
    return {
      score: {
        check: nameOf(judge),
        kind: EvalCheckKind.Judge,
        status: CheckStatus.Skipped,
        skippedBecause,
      },
      spentTokens: 0,
    };
  const result = await runJudgeCheck(
    scorer.deps,
    judge,
    traceJudgedTurnOf(record),
    scorer.suite.modelProvider,
    scorer.criterionLoader(),
  );
  const spentTokens = result.spentTokens ?? 0;
  if (result.spentUsd !== undefined || spentTokens > 0)
    judging.meter.charge({ usd: result.spentUsd ?? 0, tokens: spentTokens });
  return {
    score: {
      check: result.check,
      kind: EvalCheckKind.Judge,
      status: result.status,
      ...(result.spentUsd === undefined ? {} : { spentUsd: result.spentUsd }),
      ...reasonOf(record, result.check, result.reason, judging.showText),
    },
    spentTokens,
  };
}
