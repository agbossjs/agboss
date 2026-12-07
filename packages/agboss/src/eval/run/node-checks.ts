import { nameOf } from "../../components/name-of.js";
import { matchesPartial } from "../../testing/input-match.js";
import { usd, type Usd } from "../../units/index.js";
import type { EvalCase } from "../suite/cases.js";
import { CheckStatus, toolsOf } from "../suite/checks.js";
import { relationFailure } from "../suite/variant-relation.js";
import { variantCountsOf } from "./metamorphic.js";
import { runNode } from "./node-module.js";
import type { NodeContext, NodeOutcome } from "./node-types.js";
import {
  EvalCheckKind,
  EvalRunMode,
  METAMORPHIC_CHECK,
  TRAJECTORY_CHECK,
  type EvalCheckResult,
} from "./report.js";
import { trajectoryFailures } from "./trajectory.js";

/** The checks of an isolated node run (#862): its tools, what the case expects of the node, and its variants' relations. */

const verdictOf = (check: string, reasons: readonly string[], kind = EvalCheckKind.Tools) => ({
  check,
  kind,
  status: reasons.length === 0 ? CheckStatus.Passed : CheckStatus.Failed,
  ...(reasons.length === 0 ? {} : { reason: reasons.join("; ") }),
});

/** The case's `expected` against what the node gave: a router's route, an agent's answer. */
function expectedReasons(written: EvalCase, outcome: NodeOutcome): readonly string[] {
  const { expected } = written;
  const { observed } = outcome;
  const route =
    expected?.route === undefined || observed.route.includes(nameOf(expected.route))
      ? []
      : [`routes to ${observed.route.join(", ") || "nothing"}, not ${nameOf(expected.route)}`];
  const output =
    expected?.output === undefined || matchesPartial(outcome.answer, expected.output)
      ? []
      : ["its answer does not match expected.output"];
  return [...route, ...output];
}

/** The checks of a run on its outcome: the tools, and what the case expects of the node. */
export function nodeChecksOf(
  ctx: NodeContext,
  written: EvalCase,
  outcome: NodeOutcome,
): readonly EvalCheckResult[] {
  const tools = toolsOf(ctx.meta.tools, written.tools);
  const toolsCheck =
    tools === undefined
      ? []
      : [verdictOf(TRAJECTORY_CHECK, trajectoryFailures(tools, outcome.toolCalls))];
  const expectedCheck =
    written.expected === undefined
      ? []
      : [verdictOf("expected", expectedReasons(written, outcome))];
  return [...toolsCheck, ...expectedCheck];
}

/** One variant's run against the case's own: why its relation does not hold, none = it holds. */
async function variantFailure(
  ctx: NodeContext,
  written: EvalCase,
  run: { readonly index: number; readonly base: NodeOutcome },
): Promise<{ readonly reason?: string; readonly spentUsd: Usd; readonly spentTokens: number }> {
  const variant = written.variants?.[run.index];
  if (variant === undefined) return { spentUsd: usd(0), spentTokens: 0 };
  const label = `variant ${String(run.index + 1)}`;
  try {
    const ran = await runNode(ctx, written, variant.input);
    const failure = relationFailure(variant.relation, run.base.observed, ran.observed);
    return {
      spentUsd: ran.spentUsd,
      spentTokens: ran.spentTokens,
      ...(failure === undefined ? {} : { reason: `${label} ${failure}` }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { reason: `${label}: ${message}`, spentUsd: usd(0), spentTokens: 0 };
  }
}

/** Every variant against the case's own run (FastGate stops at the first that breaks its relation). */
export async function variantsCheck(
  ctx: NodeContext,
  written: EvalCase,
  run: { readonly base: NodeOutcome; readonly mode: EvalRunMode },
): Promise<{ readonly result: EvalCheckResult; readonly spentUsd: Usd }> {
  const failures: string[] = [];
  let spentUsd: Usd = usd(0);
  let spentTokens = 0;
  let executed = 0;
  for (const index of (written.variants ?? []).keys()) {
    const found = await variantFailure(ctx, written, { index, base: run.base });
    executed += 1;
    spentUsd = usd(spentUsd + found.spentUsd);
    spentTokens += found.spentTokens;
    if (found.reason !== undefined) failures.push(found.reason);
    if (failures.length > 0 && run.mode === EvalRunMode.FastGate) break;
  }
  const metrics = variantCountsOf(written.variants?.length ?? 0, executed);
  const result = {
    ...verdictOf(METAMORPHIC_CHECK, failures, EvalCheckKind.Metamorphic),
    metrics,
    spentUsd,
    spentTokens,
  };
  return { result, spentUsd };
}
