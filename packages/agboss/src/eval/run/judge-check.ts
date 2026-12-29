import type { AppDeps } from "../../app/app-deps.js";
import { ComponentKind, type ComponentRecord } from "../../flow/runtime/records.js";
import { verdictOfJudge } from "../../judges/declarative-judge.js";
import {
  isCodeJudge,
  type AnyJudgeInput,
  type JudgeRecord,
  type JudgeVerdict,
  type RunnableJudge,
} from "../../components/judge-decorators.js";
import type { PromptLoader } from "../../components/prompt-render.js";
import { checkedJudgeOf, loadedCriterionOf } from "../../components/judge-parts.js";
import { hydratedIfDto } from "../../dto/hydrate.js";
import type { DtoClass } from "../../dto/types.js";
import { totalCost, totalTokens, type UsageRecord } from "../../finops/usage.js";
import { plainOutputClassOf } from "../../flow/finish-output.js";
import { isJudgedBy, judgedShapeOf } from "../../flow/analyse/rules/text-agents.js";
import { runInFrame } from "../../flow/context/frame.js";
import type { ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import type { RagCallRecord } from "../../flow/runtime/rag-calls.js";
import type { HistoryTurn } from "../../flow/runtime/history.js";
import { modelReadingMaskOf } from "../../pii/model-boundary.js";
import { meteredModel } from "../../graph/agent-loop/judge-model.js";
import type { Class } from "../../components/injection.js";
import type { EvalDeps } from "../eval.js";
import { judgeModelOf, type JudgeModel } from "../judge-model.js";
import { asDeclared } from "../../models/model-pricing.js";
import { judgeBindingOf, type JudgeBinding } from "../../llm/registry.js";
import { judgeThroughReplay, markVerdict, type JudgeReplayAsk } from "../replay/judge-replay.js";
import { CheckStatus } from "../suite/checks.js";

import { judgeFrameOf, type JudgedExecution } from "./case-frame.js";
import { EvalCheckKind, type EvalCheckResult } from "./report.js";
import type { TurnToolCalls } from "./trajectory.js";
import { EvalStoreError } from "./store-not-isolated-error.js";

/**
 * A `@Judge` at run time (#396 PR 2): the judge on the output of the finish the case's last
 * turn ended at, as its DTO — created by the application's container (its services, the execution
 * through `ExecutionContext` / `TenantContext`), run in the frame of that execution. A model judge's
 * calls go through the application's models, recorded as the run's `judgeUsd` and not billed to
 * the application's budgets. A run that ended at no finish, or at one whose output the judge does
 * not judge, fails the check (S5).
 */

/** The last turn as a judge reads it. */
export interface JudgedTurn extends JudgedExecution {
  readonly finish: ComponentRecord | undefined;
  readonly output: unknown;
  /** The last turn's start line (`start <name>: <input>`). */
  readonly task: string;
  readonly toolCalls: readonly ToolCallRecord[];
  /** The tool calls of every turn of the case, each turn by its place in the case's `turns`, the last one's included (#886). */
  readonly toolCallsByTurn: readonly TurnToolCalls[];
  /** What the knowledge bases gave every agent of the turn's execution tree, in the order the searches ran (#887). */
  readonly retrievals: readonly RagCallRecord[];
  /** The thread's turns before the last one (#887). */
  readonly history: readonly HistoryTurn[];
}

/** The output class of the finish a run ended at; undefined = not a finish of the workflow. */
function finishOutputOf(deps: AppDeps, finish: string): DtoClass | undefined {
  const declaration = deps.graph.nodes.get(finish)?.declaration;
  return declaration?.kind === ComponentKind.WorkflowFinish
    ? plainOutputClassOf(declaration.options.output)
    : undefined;
}

/** Why a judge cannot judge the run's output; undefined = it can, as this class. */
function notJudged(meta: JudgeRecord, output: DtoClass | undefined, finish: string | undefined) {
  if (finish === undefined) return "the run ended at no finish";
  const { classes } = judgedShapeOf(meta.output);
  if (output !== undefined && classes.some((judged) => isJudgedBy(output, judged)))
    return undefined;
  return `the run ended at ${finish}, whose output ${meta.name} does not judge`;
}

/** Whether the judge judges what the finish of this name gives: asked before anything is spent on it. */
export const judgesFinish = (deps: AppDeps, meta: JudgeRecord, finish: string): boolean =>
  notJudged(meta, finishOutputOf(deps, finish), finish) === undefined;

/** What binding an eval judge's model reads of the application: its config and the evaluation's gateway and pricing. */
export interface JudgeBindingDeps {
  readonly config: AppDeps["config"];
  readonly evaluation: Pick<EvalDeps, "gateway" | "pricing" | "judgeLevels">;
}

/** What binding a judge's model reads of the judge. */
export type JudgeModelUse = Pick<
  JudgeRecord,
  "name" | "deps" | "prompt" | "model" | "modelProvider"
>;

/** The model and provider a judge is asked on in these dependencies. */
export const judgeModelSpecOf = (
  deps: Pick<JudgeBindingDeps, "config"> & {
    readonly evaluation: Pick<JudgeBindingDeps["evaluation"], "judgeLevels">;
  },
  meta: JudgeModelUse,
  suiteProvider: Class | undefined,
): JudgeModel =>
  judgeModelOf(meta, {
    profiled: deps.config.judges?.[meta.name],
    suiteProvider,
    levels: deps.evaluation.judgeLevels,
  });

/**
 * The judge's own model, bound for the eval and pinned: the judge's `modelProvider`, else the
 * suite's, else the application's — never the candidate workflow's own binding of a judge, so a
 * candidate does not grade itself.
 */
export function bindingOf(
  deps: JudgeBindingDeps,
  meta: JudgeModelUse,
  suiteProvider: Class | undefined,
): JudgeBinding | undefined {
  if (isCodeJudge(meta)) return undefined;
  const { gateway } = deps.evaluation;
  if (gateway === undefined) throw new Error(`${meta.name}: the application has no models`);
  return judgeBindingOf(
    meta.name,
    judgeModelSpecOf(deps, meta, suiteProvider),
    deps.config,
    gateway,
    deps.evaluation.pricing ?? asDeclared,
  );
}

const verdictResult = (
  name: string,
  verdict: JudgeVerdict,
  spent: readonly UsageRecord[],
): EvalCheckResult => ({
  check: name,
  kind: EvalCheckKind.Judge,
  status: verdict.passed ? CheckStatus.Passed : CheckStatus.Failed,
  ...(verdict.passed ? {} : { reason: verdict.reason }),
  ...(verdict.metrics === undefined ? {} : { metrics: verdict.metrics }),
  ...(spent.length === 0 ? {} : { spentUsd: totalCost(spent), spentTokens: totalTokens(spent) }),
});

/** What one judge gave on a turn: its verdict and what the judge's calls cost. */
export interface JudgedVerdict {
  readonly verdict: JudgeVerdict;
  readonly spent: readonly UsageRecord[];
}

/** A turn the judge does not judge (`why`) or whose judge threw: no verdict, never a failed answer. */
export class JudgeGaveNoVerdict extends Error {
  override name = "JudgeGaveNoVerdict";
}

/**
 * The judge's verdict on a turn, or a rejection with `JudgeGaveNoVerdict` (the turn is not one the judge
 * judges) or the judge's own error: the Judge Gate (#871) must tell a judge that failed an answer from a
 * run that gave no verdict at all.
 */
export async function judgeVerdictOn(
  deps: AppDeps,
  judge: Class<object>,
  turn: JudgedTurn,
  suiteProvider?: Class,
  loader?: PromptLoader,
  /** Where the calls are recorded as they are made: what a judge that throws has cost is known to who gave it. */
  spent: UsageRecord[] = [],
): Promise<JudgedVerdict> {
  const { meta } = checkedJudgeOf(`eval judge`, judge);
  const output = turn.finish === undefined ? undefined : finishOutputOf(deps, turn.finish.name);
  const why = notJudged(meta, output, turn.finish?.name);
  if (why !== undefined || output === undefined) throw new JudgeGaveNoVerdict(why ?? "no output");
  const binding = bindingOf(deps, meta, suiteProvider);
  // a judge's calls are the yardstick's, not the candidate's: recorded as `judgeUsd`, never billed
  // to the application's budgets (#1328)
  // its model reads as a workflow's own models read (#1328): through the application's PII policies
  const model = meteredModel(
    { name: meta.name, binding },
    spent,
    modelReadingMaskOf(deps.pii?.workflowPolicies),
  );
  const handler = deps.container.get(judge) as RunnableJudge;
  const declared = await loadedCriterionOf(meta, loader);
  const input: AnyJudgeInput = {
    // an instance of the finish's class, also of a value read back from a run artifact (#1290)
    output: hydratedIfDto(output, turn.output),
    task: turn.task,
    attempt: 0,
    toolCalls: turn.toolCalls,
    retrievals: turn.retrievals,
    history: turn.history,
    files: [],
  };
  const frame = judgeFrameOf(deps, turn, { type: judge, name: meta.name });
  const verdict = await runInFrame(frame, () =>
    verdictOfJudge(
      { name: meta.name, handler, declared, binding, maxModelCalls: meta.maxModelCalls },
      input,
      model,
    ),
  );
  return { verdict, spent };
}

/** Runs one judge check on a case's last turn; a model judge's verdict may come from the replay cache (#863). */
export async function runJudgeCheck(
  deps: AppDeps,
  judge: Class<object>,
  turn: JudgedTurn,
  suiteProvider?: Class,
  loader?: PromptLoader,
  replay?: JudgeReplayAsk,
): Promise<EvalCheckResult> {
  const { meta } = checkedJudgeOf(`eval judge`, judge);
  const live = (): Promise<EvalCheckResult> =>
    liveJudgeCheck(deps, judge, turn, suiteProvider, loader);
  // a judge with code may call anything: its verdict is never kept
  return replay === undefined || isCodeJudge(meta)
    ? live()
    : judgeThroughReplay(replay, meta.name, turn, live);
}

async function liveJudgeCheck(
  deps: AppDeps,
  judge: Class<object>,
  turn: JudgedTurn,
  suiteProvider?: Class,
  loader?: PromptLoader,
): Promise<EvalCheckResult> {
  const { meta } = checkedJudgeOf(`eval judge`, judge);
  try {
    const { verdict, spent } = await judgeVerdictOn(deps, judge, turn, suiteProvider, loader);
    return markVerdict(verdictResult(meta.name, verdict, spent));
  } catch (error) {
    // a judge that would reach a store of the application's judges nothing (#1609): the command is refused
    if (error instanceof EvalStoreError) throw error;
    if (error instanceof JudgeGaveNoVerdict)
      return {
        check: meta.name,
        kind: EvalCheckKind.Judge,
        status: CheckStatus.Failed,
        reason: error.message,
      };
    const reason = `${meta.name} threw: ${error instanceof Error ? error.message : String(error)}`;
    return { check: meta.name, kind: EvalCheckKind.Judge, status: CheckStatus.Failed, reason };
  }
}
