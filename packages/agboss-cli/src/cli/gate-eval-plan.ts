import { JudgeGateTrigger, judgeGateTtlOf } from "@agboss/core/internal";
import { CliError } from "./errors.js";
import type { GatesPolicy, Trigger, TriggerGate } from "./gates-policy.js";

/**
 * What the policy asks of the `eval` stage of `gate run` (#1464, #864, decision 127), read once and checked before a
 * suite is loaded or a model is called: a policy that cannot be honoured exactly is `gates.invalid` (exit 7), never a
 * stage that quietly runs less than it names — a gate that runs nothing, or without its limit, is no gate.
 */

/** Whether the policy asks for the eval stage at this trigger. */
export const asksEval = (policy: GatesPolicy, trigger: Trigger): boolean =>
  policy.gates?.[trigger]?.eval !== undefined;

/** What the policy asks of the hidden holdout set (#1468): the run itself (release, schedule) and/or its age (protected). */
export interface HoldoutAsk {
  readonly trigger: Trigger;
  /** `holdout: true`: this gate runs the hidden cases. */
  readonly isRun: boolean;
  /** `holdoutMaxAge`: the newest hidden run this gate accepts is no older than this. */
  readonly maxAgeMs?: number;
}

/** Which suites the stage runs. */
export type SuiteSelection = "all" | "affected" | readonly string[];

/** The eval stage's plan: how, which suites, within what limits. */
export interface EvalPlan {
  readonly mode: "fast-gate" | "stability";
  readonly selection: SuiteSelection;
  /** In USD, always beside `maxTokens`. */
  readonly maxSpendUsd?: number;
  /** Every stage has one (decision 137): the trigger's own or the project's, never a default. */
  readonly maxTokens: number;
  /** The trigger the Judge Gate and `--affected` decide by: the gate's own, never one guessed from the environment. */
  readonly judge: JudgeGateTrigger;
  readonly holdout?: HoldoutAsk;
  /** `driftMinSamples` (#866): the least executed runs a drift verdict reads from; a suite's own, when higher, stands. */
  readonly driftMinSamples?: number;
  /**
   * How long a replayed step may be reused, in ms: `0` is always live, `undefined` is a policy that says nothing (a pull
   * request then replays an attested cache for 24 hours, a protected ref nothing). Nothing replays on a schedule, a release or a holdout run.
   */
  readonly replayTtlMs: number | undefined;
}

const invalid = (message: string): CliError => new CliError("gate", "gates.invalid", message);

const JUDGE_TRIGGERS: Readonly<Record<Trigger, JudgeGateTrigger>> = {
  "pull-request": JudgeGateTrigger.PullRequest,
  protected: JudgeGateTrigger.Protected,
  release: JudgeGateTrigger.Release,
  schedule: JudgeGateTrigger.Schedule,
  // a switch of model or provider is reviewed as a change is (#726)
  "model-switch": JudgeGateTrigger.PullRequest,
};

/** `2 USD` → 2. */
const usdOf = (text: string): number => Number(text.slice(0, -" USD".length));

/** A duration of the policy in ms, or the refusal that names the line. */
function durationOf(line: string, value: string | number): number {
  const ms = judgeGateTtlOf(value);
  if (ms === undefined) throw invalid(`${line} is not a duration (30m, 24h, 7d, 0)`);
  return ms;
}

/** The suites the trigger names; a list that runs nothing, or one that repeats itself into nothing new, is refused. */
function selectionOf(trigger: Trigger, lines: NonNullable<TriggerGate["eval"]>): SuiteSelection {
  const named = lines.suites;
  if (named === undefined) return "all";
  if (named === "affected") return "affected";
  if (named.length === 0 || named.some((name) => name === ""))
    throw invalid(
      `gates.${trigger}.eval.suites names no suite: a gate that runs nothing is no gate`,
    );
  return [...new Set(named)];
}

/**
 * The limits (decision 137): every eval stage stops at a limit in tokens, the trigger's own or the project's, and there is no
 * default — a stage with none would run unbudgeted. A spend limit has its twin in tokens, since an unpriced provider never
 * reaches a spend limit.
 */
function limitsOf(
  policy: GatesPolicy,
  trigger: Trigger,
  lines: NonNullable<TriggerGate["eval"]>,
): Pick<EvalPlan, "maxSpendUsd" | "maxTokens"> {
  const maxTokens = lines.maxTokens ?? policy.eval?.maxTokens;
  if (maxTokens === undefined)
    throw invalid(
      lines.maxSpend === undefined
        ? `gates.${trigger}.eval has no maxTokens (its own or the project's eval.maxTokens): a gate that runs models stops at a limit, and none is assumed`
        : `gates.${trigger}.eval.maxSpend has no maxTokens beside it: an unpriced provider never reaches a limit in spend`,
    );
  return {
    ...(lines.maxSpend === undefined ? {} : { maxSpendUsd: usdOf(lines.maxSpend) }),
    maxTokens,
  };
}

/** Where the replay cache is forbidden — a schedule, a release (the only triggers a holdout run is on) — and a line of the trigger asks for it: refused. */
function refuseReplay(trigger: Trigger, lines: NonNullable<TriggerGate["eval"]>): void {
  const asked =
    lines.replayCacheTtl === undefined ? 0 : durationOf("replayCacheTtl", lines.replayCacheTtl);
  if (lines.replayCache === true || asked > 0)
    throw invalid(
      `gates.${trigger}.eval asks for the replay cache: a schedule, a release, a model switch and a holdout run replay nothing (replayCache: false)`,
    );
}

/**
 * What the project's lines and the trigger's say of the replay cache; where it is forbidden, none, and asking for it is
 * refused. `undefined`: the policy says nothing — a pull request replays an attested cache for 24 hours then (decision 142).
 */
function replayTtlOf(
  policy: GatesPolicy,
  trigger: Trigger,
  lines: NonNullable<TriggerGate["eval"]>,
): number | undefined {
  // a hidden set is asked for on a release or a schedule only (the policy refuses it elsewhere), so these two are the forbidden triggers
  // a model switch replays nothing either: a cached step of the base's model would stand for the candidate's (#726)
  if (trigger === "release" || trigger === "schedule" || trigger === "model-switch") {
    refuseReplay(trigger, lines);
    return 0;
  }
  if (lines.replayCache === false) return 0;
  const given = lines.replayCacheTtl ?? policy.eval?.replayCacheTtl;
  return given === undefined ? undefined : durationOf("replayCacheTtl", given);
}

/** The hidden set's part of the plan, when the trigger asks for any. */
function holdoutOf(
  trigger: Trigger,
  lines: NonNullable<TriggerGate["eval"]>,
): HoldoutAsk | undefined {
  const isRun = lines.holdout === true;
  if (!isRun && lines.holdoutMaxAge === undefined) return undefined;
  return {
    trigger,
    isRun,
    ...(lines.holdoutMaxAge === undefined
      ? {}
      : { maxAgeMs: durationOf("holdoutMaxAge", lines.holdoutMaxAge) }),
  };
}

/**
 * The plan of the trigger's eval stage. The mode is the policy's, else the fast gate on a pull request and the stability
 * measurement everywhere else — a protected ref, a release and a schedule measure; they do not stop at the first failure.
 */
export function evalPlanOf(policy: GatesPolicy, trigger: Trigger): EvalPlan {
  const lines = policy.gates?.[trigger]?.eval;
  if (lines === undefined) throw invalid(`gates.${trigger} asks for no eval stage`);
  const holdout = holdoutOf(trigger, lines);
  return {
    mode: lines.mode ?? (trigger === "pull-request" ? "fast-gate" : "stability"),
    selection: selectionOf(trigger, lines),
    ...limitsOf(policy, trigger, lines),
    judge: JUDGE_TRIGGERS[trigger],
    ...(holdout === undefined ? {} : { holdout }),
    ...(lines.driftMinSamples === undefined ? {} : { driftMinSamples: lines.driftMinSamples }),
    replayTtlMs: replayTtlOf(policy, trigger, lines),
  };
}
