import { loadEvalSuites } from "@agboss/core/internal";
import { runAllOf } from "../eval/run-all.js";
import { loadCliApplication } from "./cli-application.js";
import {
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
  type OptionValues,
} from "./context.js";
import { CliError, usageError } from "./errors.js";
import type { EvalPlan } from "./gate-eval-plan.js";
import type { Trigger } from "./gates-policy.js";

/**
 * The run the `eval` stage of `gate run` makes (#1464): `agboss eval run --all` with the options of the policy's plan and
 * nothing else — no flag that weakens a gate reaches it.
 */

/** The options of `gate run` the eval stage shares with `eval run`: where the project is and which profile and base it reads. */
const SHARED_OPTIONS = ["application", "project", "base", "profile"] as const;

/**
 * The options of the run, built from the plan alone — the only values the stage takes from the command line are where
 * the project is. Exported so a test can pin that no flag that weakens a gate is ever in them.
 */
export function evalRunValuesOf(
  context: CommandContext,
  trigger: Trigger,
  plan: EvalPlan,
): OptionValues {
  const shared = Object.fromEntries(
    SHARED_OPTIONS.flatMap((name) => {
      const given = textOption(context.values, name);
      return given === undefined ? [] : [[name, given]];
    }),
  );
  const base = textOption(context.values, "base");
  if (plan.selection === "affected" && base === undefined && trigger === "pull-request")
    throw usageError(
      "gate run",
      "usage.option-missing",
      `gates.${trigger}.eval.suites: affected needs --base <ref>: the baselines of the base branch say what changed, not the ones in a tree under review`,
    );
  return {
    ...shared,
    mode: plan.mode,
    ...(plan.selection === "affected" ? { affected: base ?? "" } : { all: true }),
    ...(plan.maxSpendUsd === undefined ? {} : { "max-spend": String(plan.maxSpendUsd) }),
    "max-tokens": String(plan.maxTokens),
  };
}

/** Every suite the policy names must be a suite of the application: a renamed suite is not one a gate stops running. */
async function checkNamedSuites(
  context: CommandContext,
  application: Parameters<typeof loadEvalSuites>[0],
  named: readonly string[],
  trigger: Trigger,
): Promise<void> {
  const known = new Set(
    (await loadEvalSuites(application, loadOptions(context))).map((one) => one.name),
  );
  const missing = named.filter((name) => !known.has(name));
  if (missing.length > 0)
    throw new CliError(
      "gate",
      "gates.invalid",
      `gates.${trigger}.eval.suites names ${missing.join(", ")}, which the application has no eval suite of`,
    );
}

/** The context `eval run --all` runs in: its own command and no verb, the options of the plan. */
export const runContextOf = (
  context: CommandContext,
  trigger: Trigger,
  plan: EvalPlan,
): CommandContext => ({
  ...context,
  command: "eval run",
  positionals: [],
  values: evalRunValuesOf(context, trigger, plan),
});

/** The run, once the plan was admitted; the failure it came to, if any. */
export async function ranOf(
  context: CommandContext,
  trigger: Trigger,
  plan: EvalPlan,
): Promise<CommandOutcome> {
  const run = runContextOf(context, trigger, plan);
  const loaded = await loadCliApplication(run);
  const only = typeof plan.selection === "string" ? undefined : plan.selection;
  if (only !== undefined) await checkNamedSuites(run, loaded.application, only, trigger);
  return runAllOf(run, loaded, undefined, {
    trigger: plan.judge,
    only,
    driftMinSamples: plan.driftMinSamples,
    replayTtlMs: plan.replayTtlMs,
  });
}
