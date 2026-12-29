import { type Usd, usd } from "../../units/index.js";
import type { JudgedTurn } from "./judge-check.js";
import { turnsOfCase, type EvalCase, type EvalVariant } from "../suite/cases.js";
import { CheckStatus } from "../suite/checks.js";
import type { CaseContextValues } from "./case-frame.js";
import { writeCaseHistory } from "./case-history.js";
import type { SuiteRunParts } from "./case-run.js";
import { hooksOf, runHooks } from "./attempt-hooks.js";
import { attemptOf, withAttemptApp } from "./attempt-scope.js";
import { runTurns } from "./case-turns.js";
import { EvalCheckKind, EvalRunMode, METAMORPHIC_CHECK, type EvalCheckResult } from "./report.js";
import { observedOf } from "./observed.js";
import { relationFailure, type EvalObserved } from "../suite/variant-relation.js";

/**
 * `agboss eval run --metamorphic` (#396 PR 7, #862): each of a case's `variants` — its last turn
 * reworded or changed — runs on a thread of its own with the case's history and earlier turns, and
 * its run must have the relation to the case's own run that the variant declares (`sameRoute()`,
 * `sameDecision()`, `mustClarify()`, `expectedRoute(…)`, `expectedFinish(…)`, `customRelation(…)`):
 * a paraphrase keeps the decision, a threshold-crossing counterfactual changes it on purpose, and
 * nothing is assumed. `FastGate` stops at the first variant whose relation does not hold.
 */

/** What the check says, and what its variants' runs spent. */
export interface MetamorphicOutcome {
  readonly result: EvalCheckResult;
  readonly spentUsd: Usd;
}

/** What one variant's run found and spent: dollars and tokens (the budget counts both, #884). */
interface VariantFound {
  readonly failures: readonly string[];
  readonly spentUsd: Usd;
  readonly spentTokens: number;
}

/** A variant check's metrics (#864): the variants planned, run and skipped; a skipped one is neither passed nor failed. */
export const variantCountsOf = (
  planned: number,
  executed: number,
): {
  readonly variants: number;
  readonly executedVariants: number;
  readonly skippedVariants: number;
} => ({
  variants: planned,
  executedVariants: executed,
  skippedVariants: planned - executed,
});

/** Why one variant's run does not have its relation; none = it holds. */
async function variantFailures(
  suiteParts: SuiteRunParts,
  written: EvalCase,
  run: {
    readonly variant: EvalVariant;
    readonly index: number;
    readonly values: CaseContextValues;
    readonly number: number;
  },
  base: EvalObserved,
): Promise<VariantFound> {
  const label = `variant ${String(run.index + 1)}`;
  // a variant is an attempt of its own (#884): its hooks, its instance
  const attempt = attemptOf(
    suiteParts.suite.name,
    {
      case: written.name,
      run: run.number,
      variant: run.index + 1,
      seed: written.given?.seed,
    },
    suiteParts.workerId,
  );
  const before = await runHooks(
    hooksOf(suiteParts, written, "beforeAttempt"),
    attempt,
    "beforeAttempt",
  );
  const after = hooksOf(suiteParts, written, "afterAttempt");
  let found: VariantFound;
  try {
    found =
      before === undefined
        ? await withAttemptApp(suiteParts, written, {
            run: (parts) => variantOn(parts, written, run, base),
            refused: (error, before) => ({
              failures: [`${label}: ${error.code}: ${error.message}`],
              spentUsd: before?.spentUsd ?? usd(0),
              spentTokens: before?.spentTokens ?? 0,
            }),
          })
        : { failures: [`${label}: ${before.code}`], spentUsd: usd(0), spentTokens: 0 };
  } catch (error) {
    // the variant broke for a reason of its own: the cleanup still happens, and it is the one that is thrown
    await runHooks(after, attempt, "afterAttempt");
    throw error;
  }
  const notCleaned = await runHooks(after, attempt, "afterAttempt");
  if (notCleaned === undefined) return found;
  const failure = `${label}: ${notCleaned.code}: ${notCleaned.message}`;
  return { ...found, failures: [...found.failures, failure] };
}

async function variantOn(
  parts: SuiteRunParts,
  written: EvalCase,
  run: {
    readonly variant: EvalVariant;
    readonly index: number;
    readonly values: CaseContextValues;
    readonly number: number;
  },
  base: EvalObserved,
): Promise<VariantFound> {
  const label = `variant ${String(run.index + 1)}`;
  const threadId = parts.newThreadId();
  await writeCaseHistory(
    parts.deps,
    { tenantId: run.values.tenant.tenantId, threadId },
    written.history ?? [],
  );
  const turns = [...turnsOfCase(written).slice(0, -1), run.variant];
  const outcome = await runTurns(
    parts,
    { ...written, turns },
    { threadId, values: run.values, run: run.number, variantIndex: run.index },
  );
  if (outcome.kind === "failed")
    return {
      failures: [`${label}: ${outcome.error.code}: ${outcome.error.message}`],
      spentUsd: outcome.spentUsd,
      spentTokens: outcome.spentTokens,
    };
  const failure = relationFailure(run.variant.relation, base, observedOf(outcome.last));
  return {
    failures: failure === undefined ? [] : [`${label} ${failure}`],
    spentUsd: outcome.spentUsd,
    spentTokens: outcome.spentTokens,
  };
}

/** Every variant of the case against its own last turn's run. */
export async function runMetamorphicCheck(
  parts: SuiteRunParts,
  written: EvalCase,
  values: CaseContextValues,
  base: EvalObserved,
  number: number,
): Promise<MetamorphicOutcome> {
  const failures: string[] = [];
  let spentUsd: Usd = usd(0);
  let spentTokens = 0;
  let executed = 0;
  for (const [index, variant] of (written.variants ?? []).entries()) {
    const found = await variantFailures(parts, written, { variant, index, values, number }, base);
    executed += 1;
    failures.push(...found.failures);
    spentUsd = usd(spentUsd + found.spentUsd);
    spentTokens += found.spentTokens;
    // FastGate: the first variant that breaks its relation decides the check; the stability measurement runs them all
    if (found.failures.length > 0 && parts.mode === EvalRunMode.FastGate) break;
  }
  const metrics = variantCountsOf(written.variants?.length ?? 0, executed);
  const result: EvalCheckResult =
    failures.length === 0
      ? {
          check: METAMORPHIC_CHECK,
          kind: EvalCheckKind.Metamorphic,
          status: CheckStatus.Passed,
          metrics,
          spentUsd,
          spentTokens,
        }
      : {
          check: METAMORPHIC_CHECK,
          kind: EvalCheckKind.Metamorphic,
          status: CheckStatus.Failed,
          reason: failures.join("; "),
          metrics,
          spentUsd,
          spentTokens,
        };
  return { result, spentUsd };
}

/**
 * `--metamorphic` (#396 PR 7), after every other check — the costliest, the variants' runs:
 * skipped when the cascade stopped at `skippedBy`; none for a case without variants.
 */
export async function metamorphicResultOf(
  parts: SuiteRunParts,
  written: EvalCase,
  base: { readonly turn: JudgedTurn; readonly observed: EvalObserved; readonly run: number },
  skippedBy: string | undefined,
): Promise<EvalCheckResult | undefined> {
  if (parts.isMetamorphic !== true || (written.variants?.length ?? 0) === 0) return undefined;
  if (skippedBy !== undefined)
    return {
      check: METAMORPHIC_CHECK,
      kind: EvalCheckKind.Metamorphic,
      status: CheckStatus.Skipped,
      skippedBy,
      metrics: variantCountsOf(written.variants?.length ?? 0, 0),
    };
  return (await runMetamorphicCheck(parts, written, base.turn.values, base.observed, base.run))
    .result;
}
