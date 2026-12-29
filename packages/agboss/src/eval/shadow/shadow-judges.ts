import type { AppDeps } from "../../app/app-deps.js";
import { ExecutionStatus, type ExecutionOutput } from "../../app/types.js";
import type { Class } from "../../components/injection.js";
import type { PromptLoader } from "../../components/prompt-render.js";
import { nameOf } from "../../components/name-of.js";
import { startLine } from "../../flow/runtime/history.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../../infrastructure/execution-history-types.js";
import { totalCost, totalTokens } from "../../finops/usage.js";
import { storedJudgedOutput } from "../../pii/final-output-mask.js";
import { judgeVerdictOn, type JudgedTurn } from "../run/judge-check.js";
import { traceJudgedTurnOf } from "../score/score-judging.js";
import { EvalStoreError } from "../run/store-not-isolated-error.js";

/**
 * `agboss eval shadow-replay --judges` (#726, carried over from #1477): the eval suites' judges of a record's start on
 * the output production kept and on the candidate's, so a model switch is read by its judged quality and not by its
 * route alone. A judge reads each side as `score-traces` reads a kept execution — the stored task line and output, its
 * tool calls and searches, no earlier turn — and runs only when both sides finished: a pass rate compares like with like.
 * Its verdict is structure (passed, failed, no verdict), never its reason: the report can be handed around.
 */

/** One judge of a start: its class and the provider its suite pins its model to. */
export interface ShadowJudge {
  readonly judge: Class<object>;
  readonly suiteProvider?: Class | undefined;
}

/** What a judge said of one side. */
export enum ShadowJudgeOutcome {
  Passed = "passed",
  Failed = "failed",
  /** It did not run (a side that did not finish), threw, or does not judge the finish reached: never a pass. */
  NoVerdict = "no-verdict",
}

/** One judge on both sides of a replay. */
export interface ShadowJudgeVerdict {
  readonly judge: string;
  readonly kept: ShadowJudgeOutcome;
  readonly candidate: ShadowJudgeOutcome;
}

/** What the judges of a replay said, and what their model calls cost. */
export interface ShadowJudged {
  readonly verdicts: readonly ShadowJudgeVerdict[];
  readonly usd: number;
  readonly tokens: number;
}

/** Where the judges run: the replay's workflow and the loader of their criteria. */
export interface ShadowJudgeWorld {
  readonly deps: AppDeps;
  readonly loader: PromptLoader;
}

/** Both sides as a judge reads them; `undefined` for a side that did not finish. */
export interface ShadowJudgedSides {
  readonly kept: JudgedTurn | undefined;
  readonly candidate: JudgedTurn | undefined;
}

/** The kept execution as a judge reads it, when it finished. */
export const keptTurnOf = (record: ExecutionHistoryRecord): JudgedTurn | undefined =>
  record.status === ExecutionHistoryStatus.Finished && record.finish !== undefined
    ? traceJudgedTurnOf(record)
    : undefined;

/**
 * The candidate as a judge reads it, when it finished: its own kept record when it keeps a history, else its last
 * output — stored as its history would store it, on the kept execution's task line.
 */
export async function candidateTurnOf(
  deps: AppDeps,
  kept: ExecutionHistoryRecord,
  recorded: ExecutionHistoryRecord | undefined,
  output: ExecutionOutput | undefined,
): Promise<JudgedTurn | undefined> {
  if (recorded !== undefined) return keptTurnOf(recorded);
  if (output?.status !== ExecutionStatus.Finished) return undefined;
  return {
    executionId: output.executionId,
    threadId: output.threadId,
    values: traceJudgedTurnOf(kept).values,
    finish: output.finish,
    output: await storedJudgedOutput(deps, output.finish.name, output.output),
    task: startLine(kept.start.name, kept.input),
    toolCalls: output.toolCalls,
    toolCallsByTurn: [{ turn: 0, calls: output.toolCalls }],
    retrievals: output.retrievals,
    history: [],
  };
}

/** One judge on one side, and what its model calls cost. */
async function outcomeOn(
  world: ShadowJudgeWorld,
  one: ShadowJudge,
  turn: JudgedTurn,
): Promise<{
  readonly outcome: ShadowJudgeOutcome;
  readonly usd: number;
  readonly tokens: number;
}> {
  try {
    const { verdict, spent } = await judgeVerdictOn(
      world.deps,
      one.judge,
      turn,
      one.suiteProvider,
      world.loader,
    );
    return {
      outcome: verdict.passed ? ShadowJudgeOutcome.Passed : ShadowJudgeOutcome.Failed,
      usd: totalCost(spent),
      tokens: totalTokens(spent),
    };
  } catch (error) {
    if (error instanceof EvalStoreError) throw error;
    // a judge that threw, or does not judge this finish: no verdict, and nothing it spent is heard
    return { outcome: ShadowJudgeOutcome.NoVerdict, usd: 0, tokens: 0 };
  }
}

/** Every judge on both sides; a replay where either side did not finish is no verdict on both, and costs nothing. */
export async function judgedReplay(
  world: ShadowJudgeWorld,
  judges: readonly ShadowJudge[],
  sides: ShadowJudgedSides,
): Promise<ShadowJudged> {
  const verdicts: ShadowJudgeVerdict[] = [];
  let usd = 0;
  let tokens = 0;
  for (const one of judges) {
    const judge = nameOf(one.judge);
    const { kept, candidate } = sides;
    if (kept === undefined || candidate === undefined) {
      verdicts.push({
        judge,
        kept: ShadowJudgeOutcome.NoVerdict,
        candidate: ShadowJudgeOutcome.NoVerdict,
      });
      continue;
    }
    const before = await outcomeOn(world, one, kept);
    const after = await outcomeOn(world, one, candidate);
    usd += before.usd + after.usd;
    tokens += before.tokens + after.tokens;
    verdicts.push({ judge, kept: before.outcome, candidate: after.outcome });
  }
  return { verdicts, usd, tokens };
}
