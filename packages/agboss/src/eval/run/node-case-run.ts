import { AGBossError } from "../../core/errors.js";
import { usd } from "../../units/index.js";
import type { EvalCase } from "../suite/cases.js";
import { CheckStatus } from "../suite/checks.js";
import { variantCountsOf } from "./metamorphic.js";
import { nodeChecksOf, variantsCheck } from "./node-checks.js";
import { hookOutcomeOf } from "./node-hooks.js";
import { runNode } from "./node-module.js";
import type { NodeContext, NodeOutcome } from "./node-types.js";
import {
  EvalCheckKind,
  EvalRunMode,
  METAMORPHIC_CHECK,
  type EvalCheckResult,
  type EvalRunResult,
} from "./report.js";
import { attemptOf as attemptIdsOf } from "./attempt-scope.js";
import { spendOf } from "./case-result.js";
import { EvalStoreError } from "./store-not-isolated-error.js";
import { runThroughReplay } from "../replay/run-replay.js";

/** One run of one case of a suite of one node (#862): the node run in its own module, the checks, the variants, the hooks around them. */

/** How a run is planned. */
export interface NodeRunPlan {
  readonly number: number;
  readonly isMetamorphic: boolean;
  readonly mode: EvalRunMode;
}

const errorOf = (error: unknown): { readonly code: string; readonly message: string } =>
  error instanceof AGBossError
    ? { code: error.code, message: error.message }
    : { code: "internal", message: error instanceof Error ? error.message : String(error) };

const noSpend = { executionUsd: usd(0), judgeUsd: usd(0), totalUsd: usd(0) };

/** The check of the variants: skipped when the case already failed in the fast gate, else run. */
async function variantChecks(
  ctx: NodeContext,
  written: EvalCase,
  run: {
    readonly checks: readonly EvalCheckResult[];
    readonly base: NodeOutcome;
    readonly plan: NodeRunPlan;
  },
): Promise<readonly EvalCheckResult[]> {
  if (!run.plan.isMetamorphic || (written.variants?.length ?? 0) === 0) return [];
  const failed = run.checks.find((check) => check.status === CheckStatus.Failed)?.check;
  if (failed !== undefined && run.plan.mode === EvalRunMode.FastGate)
    return [
      {
        check: METAMORPHIC_CHECK,
        kind: EvalCheckKind.Metamorphic,
        status: CheckStatus.Skipped,
        skippedBy: failed,
        metrics: variantCountsOf(written.variants?.length ?? 0, 0),
      },
    ];
  return [(await variantsCheck(ctx, written, { base: run.base, mode: run.plan.mode })).result];
}

/** The run, its checks and its variants, as the result of the attempt. */
async function attemptOf(
  ctx: NodeContext,
  written: EvalCase,
  run: {
    readonly ids: Pick<EvalRunResult, "run" | "threadId" | "tenantId">;
    readonly plan: NodeRunPlan;
  },
): Promise<EvalRunResult> {
  let outcome: NodeOutcome;
  try {
    outcome = await runNode(ctx, written, "input" in written ? written.input : undefined);
  } catch (error) {
    // no run of the suite can start: the caller gets the refusal, as from a suite of a workflow
    if (error instanceof EvalStoreError) throw error;
    return { ...run.ids, passed: false, checks: [], error: errorOf(error), ...noSpend };
  }
  const own = nodeChecksOf(ctx, written, outcome);
  const variants = await variantChecks(ctx, written, {
    checks: own,
    base: outcome,
    plan: run.plan,
  });
  const checks = [...own, ...variants];
  return {
    ...run.ids,
    ...(outcome.observed.finish === undefined ? {} : { finish: outcome.observed.finish }),
    passed: checks.every((check) => check.status === CheckStatus.Passed),
    checks,
    ...spendOf(outcome.spentUsd, checks),
    executionTokens: outcome.spentTokens,
    observed: outcome.observed,
  };
}

/** One run of one case: its hooks around the attempt. */
export function runNodeCaseOnce(
  ctx: NodeContext,
  written: EvalCase,
  plan: NodeRunPlan,
): Promise<EvalRunResult> {
  const ids = {
    run: plan.number,
    threadId: `node-${written.name}-${String(plan.number)}`,
    tenantId: "default",
  };
  const { seed } = written.given ?? {};
  const attempt = {
    ...attemptIdsOf(ctx.meta.name, { case: written.name, run: plan.number }, ctx.workerId),
    ...(seed === undefined ? {} : { seed }),
  };
  const live = (): Promise<EvalRunResult> => attemptOf(ctx, written, { ids, plan });
  return hookOutcomeOf(ctx.meta, written, attempt, () =>
    ctx.replay === undefined
      ? live()
      : runThroughReplay(
          {
            replay: ctx.replay,
            suite: ctx.meta.name,
            caseName: written.name,
            run: plan.number,
          },
          live,
        ),
  );
}
