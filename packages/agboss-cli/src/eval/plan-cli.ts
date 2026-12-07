import {
  checkEvalSuite,
  JudgeGateTrigger,
  loadEvalSuites,
  planOfSuite,
  type FoundEvalSuite,
  type PlanOptions,
  type SuitePlan,
} from "@agboss/core/internal";
import type { EvalTier } from "@agboss/core/eval";
import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { loadCliApplication, type CliApplication } from "../cli/cli-application.js";
import {
  flagOption,
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import type { AffectedReason } from "./affected.js";
import { reasonsLineOf } from "./affected.js";
import { baselineSourceOf, type BaselineSource } from "./affected-baseline.js";
import { affectedOptionOf, selectionOf, type SuiteSelection } from "./affected-cli.js";
import { triggerOf } from "./judge-gate-cli.js";
import { replayPlansOf } from "./plan-replay.js";
import { isNodeSuite } from "./run-shared.js";
import { rootOf } from "./surfaces-cli.js";
import { metamorphicOf, modeOf, runsOf, suiteOf, tierOf } from "./run-options.js";

/**
 * `agboss eval plan [--suite <name> | --all | --affected [<base-ref>]] [--profile <name>] [--tier <core|full>]
 * [--mode <fast-gate|stability>] [--runs <k>] [--metamorphic | --no-metamorphic] [--baseline-dir <dir>] [--json]`
 * (#863): what `eval run` would do, at $0 — the suites it would run (and why each affected one is), the runs, the
 * variants, the model judge calls, and what the baseline says they cost. Nothing runs, no model is called, no
 * key is needed. The JSON is `agboss.eval-plan`; the coverage report (#867) reads it.
 */

export const EVAL_PLAN_KIND = "agboss.eval-plan";
export const EVAL_PLAN_SCHEMA_VERSION = 1;

const COMMAND = "eval plan";

type Select = "suite" | "all" | "affected";

/** What a suite's baseline says it costs: the mean per executed run of each case, times the runs planned. */
interface Estimate {
  /** `null`: the suite has no baseline to price it by. */
  readonly usd: number | null;
  readonly tokens: number | null;
  /** The planned cases the baseline has no figure for: the estimate leaves them out. */
  readonly unpricedCases: number;
}

/** One suite of a plan. */
export interface PlannedSuite {
  readonly suite: string;
  readonly file: string;
  readonly kind: "workflow" | "node";
  /** Whether `eval run` with the same options would run it. */
  readonly isSelected: boolean;
  /** `--affected` only: whether a change can have touched it; `null` when the plan did not ask. */
  readonly isAffected: boolean | null;
  readonly reasons: readonly AffectedReason[];
  readonly baseline: { readonly file: string; readonly ref?: string; readonly isPresent: boolean };
  readonly plan: SuitePlan;
  readonly estimate: Estimate;
  /** `--replay-unchanged` (#863): what a run would take from the cache; absent without it. */
  readonly replay?: SuiteReplayPlan;
}

/** What a run of a suite would replay from `.agboss/eval-cache/` and why the rest is live. */
export interface SuiteReplayPlan {
  /** The runs of a suite of one node a fresh entry stands for, and the runs that would be live. */
  readonly runs: { readonly replayed: number; readonly live: number };
  /** What the replayed runs cost live, which this run would not spend. */
  readonly savedUsd: number;
  /** Why a run would be live, one line each, `case#run: tool implementation changed: issue-refund-tool`. */
  readonly reasons: readonly string[];
  /** A model judge's verdict is keyed by what it is shown, which only a run produces: its count is known after it. */
  readonly judges: "known-after-the-run" | "none";
}

function selectOf(context: CommandContext): Select {
  const given = [
    textOption(context.values, "suite") === undefined ? undefined : "suite",
    flagOption(context.values, "all") ? "all" : undefined,
    affectedOptionOf(context) === undefined ? undefined : "affected",
  ].filter((one): one is Select => one !== undefined);
  if (given.length > 1)
    throw usageError(COMMAND, "usage.option-value", "--suite, --all and --affected are exclusive");
  return given[0] ?? "all";
}

function estimateOf(plan: SuitePlan, baseline: BaselineSource): Estimate {
  if (baseline.standing.kind !== "found")
    return { usd: null, tokens: null, unpricedCases: plan.cases.length };
  const known = new Map(baseline.standing.section.cases.map((one) => [one.caseId, one.metrics]));
  let usd = 0;
  let tokens = 0;
  let unpriced = 0;
  for (const planned of plan.cases) {
    const metrics = known.get(planned.name);
    if (metrics === undefined) unpriced += 1;
    else {
      usd += metrics.usd * planned.executions;
      tokens += metrics.tokens * planned.executions;
    }
  }
  return { usd: Number(usd.toFixed(6)), tokens: Math.round(tokens), unpricedCases: unpriced };
}

/** The suites the selection names, loaded; `--suite` as `eval run` reads it (optional with one suite). */
async function suitesOf(
  context: CommandContext,
  loaded: CliApplication,
  select: Select,
): Promise<readonly FoundEvalSuite[]> {
  const found = [...(await loadEvalSuites(loaded.application, loadOptions(context)))].sort(
    (a, b) => (a.name < b.name ? -1 : 1),
  );
  if (select === "suite") return [suiteOf(context, found)];
  return found;
}

const usdText = (value: number | null): string => (value === null ? "?" : `$${value.toFixed(4)}`);

/** The table a person reads. */
function linesOf(suites: readonly PlannedSuite[]): string[] {
  return suites.map((one) => {
    const state = one.isSelected ? "run " : "skip";
    const why = one.reasons.length === 0 ? "" : `  ← ${reasonsLineOf(one.reasons)}`;
    return `${state}  ${one.suite}  ${String(one.plan.cases.length)} cases · ${String(one.plan.executions)} runs · ${String(one.plan.judgeCalls)} judge calls · ~${usdText(one.estimate.usd)}${why}`;
  });
}

/** One suite of the plan: what `--affected` decided of it, what a run of it would do, what it would cost. */
function plannedSuiteOf(
  context: CommandContext,
  loaded: CliApplication,
  found: FoundEvalSuite,
  how: {
    readonly tier: EvalTier;
    readonly options: PlanOptions;
    readonly decided: SuiteSelection | undefined;
  },
): PlannedSuite {
  const { decided } = how;
  const baseline = decided?.baseline ?? baselineSourceOf(context, found.name, how.tier, undefined);
  const plan = planOfSuite(checkEvalSuite(loaded.application, found.suite), how.options);
  const root = rootOf(context, loaded.path.file);
  return {
    suite: found.name,
    file: relative(realpathSync(root), realpathSync(found.file)).split(sep).join("/"),
    kind: isNodeSuite(found) ? "node" : "workflow",
    isSelected: decided === undefined || decided.isAffected,
    isAffected: decided === undefined ? null : decided.isAffected,
    reasons: decided?.reasons ?? [],
    baseline: {
      file: baseline.file,
      ...(baseline.ref === undefined ? {} : { ref: baseline.ref }),
      isPresent: baseline.standing.kind !== "none",
    },
    plan,
    estimate: estimateOf(plan, baseline),
  };
}

/** What the suites a run would run come to; the price is unknown when any of them has none. */
function totalsOf(planned: readonly PlannedSuite[]): Record<string, number | null> {
  const chosen = planned.filter((one) => one.isSelected);
  const priced = chosen.every((one) => one.estimate.usd !== null);
  const sum = (pick: (one: PlannedSuite) => number): number =>
    chosen.reduce((total, one) => total + pick(one), 0);
  return {
    suites: planned.length,
    selected: chosen.length,
    executions: sum((one) => one.plan.executions),
    judgeCalls: sum((one) => one.plan.judgeCalls),
    usd: priced ? Number(sum((one) => one.estimate.usd ?? 0).toFixed(6)) : null,
    tokens: priced ? sum((one) => one.estimate.tokens ?? 0) : null,
  };
}

/** What `--affected` decided of each suite, by name; none without the option. */
async function decidedOf(
  context: CommandContext,
  loaded: CliApplication,
  suites: readonly FoundEvalSuite[],
  how: { readonly tier: EvalTier; readonly trigger: JudgeGateTrigger },
): Promise<ReadonlyMap<string, SuiteSelection>> {
  const ref = affectedOptionOf(context);
  if (ref === undefined) return new Map();
  const found = await selectionOf(context, loaded, suites, { ...how, ref });
  return new Map(found.map((one) => [one.suite, one]));
}

export async function evalPlanCommand(context: CommandContext): Promise<CommandOutcome> {
  const select = selectOf(context);
  const tier: EvalTier = tierOf(context);
  const runs = runsOf(context);
  const metamorphic = metamorphicOf(context);
  const options: PlanOptions = {
    mode: modeOf(context),
    tier,
    ...(runs === undefined ? {} : { runs }),
    ...(metamorphic === undefined ? {} : { metamorphic }),
  };
  const loaded = await loadCliApplication(context);
  const suites = await suitesOf(context, loaded, select);
  // the run's own trigger (`--trigger local`, else the environment's): a protected, release or schedule run is whole
  const trigger = triggerOf(context);
  const decided = await decidedOf(context, loaded, suites, { tier, trigger });
  const planned = suites.map((found) =>
    plannedSuiteOf(context, loaded, found, { tier, options, decided: decided.get(found.name) }),
  );
  const withReplay = await replayPlansOf(context, loaded, suites, planned, trigger);
  const totals = totalsOf(withReplay);
  for (const line of linesOf(withReplay)) context.say(line);
  context.say(
    `\n${String(totals.selected)} of ${String(totals.suites)} suites · ${String(totals.executions)} runs · ${String(totals.judgeCalls)} judge calls · ~${usdText(totals.usd ?? null)} (the baselines' figures; an upper bound: a fast gate stops a case at its first failure)`,
  );
  const ref = affectedOptionOf(context);
  return {
    result: {
      kind: EVAL_PLAN_KIND,
      schemaVersion: EVAL_PLAN_SCHEMA_VERSION,
      select,
      ...(ref === undefined || ref === "" ? {} : { baseRef: ref }),
      trigger,
      options,
      suites: withReplay,
      totals,
    },
  };
}
