import {
  loadEvalSuites,
  traceScorerOf,
  type BuiltApplication,
  type FoundEvalSuite,
  type JudgeGateTrigger,
} from "@agboss/core/internal";
import { compareText } from "../analysis/closure-text.js";
import type { CliApplication } from "../cli/cli-application.js";
import { flagOption, loadOptions, textOption, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { affectedOptionOf } from "./affected-cli.js";
import { commandOf } from "./matrix-profiles.js";
import { affectedOf } from "./run-affected.js";
import { suiteOf } from "./run-options.js";
import { isNodeSuite, notForNode } from "./run-shared.js";

/** The suites an `agboss eval matrix` runs (#1476): one, a workflow's, every one, or those a change touched. */

/** At most one of `--suite`, `--workflow`, `--all` and `--affected` chooses (none takes the application's only suite): a usage error before anything is loaded. */
export function checkSuiteOptions(context: CommandContext): void {
  const given = [
    textOption(context.values, "suite") === undefined ? undefined : "suite",
    textOption(context.values, "workflow") === undefined ? undefined : "workflow",
    flagOption(context.values, "all") ? "all" : undefined,
    affectedOptionOf(context) === undefined ? undefined : "affected",
  ].filter((one) => one !== undefined);
  if (given.length > 1)
    throw usageError(
      commandOf(),
      "usage.option-value",
      `options --${given.join(", --")} cannot be given together: they each choose the suites`,
    );
}

const nameOf = (found: FoundEvalSuite): string => found.name;

/** The suites to run, from the options; the suites of one node say why they do not (they run on no application, no profile). */
export async function suitesOf(
  context: CommandContext,
  loaded: CliApplication,
  base: BuiltApplication,
  trigger: JudgeGateTrigger,
): Promise<{
  readonly suites: readonly FoundEvalSuite[];
  readonly skipped: readonly string[];
}> {
  const every = [...(await loadEvalSuites(loaded.application, loadOptions(context)))].sort((a, b) =>
    compareText(a.name, b.name),
  );
  const own = every.filter((found) => !isNodeSuite(found));
  const nodes = every.filter(isNodeSuite);
  const named = textOption(context.values, "suite");
  const one = nodes.find((found) => found.name === named);
  if (one !== undefined) throw notForNode(one, "--profiles");
  const workflow = textOption(context.values, "workflow");
  const chosen = await chosenOf(context, loaded, own, base, workflow, trigger);
  if (chosen.length === 0)
    throw new CliError(
      "usage",
      "eval.no-suites",
      "the application has no eval suite of a workflow (eval-suites/*.eval-suite.ts): a matrix compares what a profile changes in one",
    );
  return { suites: chosen, skipped: nodes.map(nameOf) };
}

async function chosenOf(
  context: CommandContext,
  loaded: CliApplication,
  own: readonly FoundEvalSuite[],
  base: BuiltApplication,
  workflow: string | undefined,
  trigger: JudgeGateTrigger,
): Promise<readonly FoundEvalSuite[]> {
  if (workflow !== undefined) {
    const found = own.filter((one) => traceScorerOf(base, one.suite).workflow === workflow);
    if (found.length === 0)
      throw new CliError(
        "usage",
        "eval.unknown-suite",
        `no eval suite runs the workflow "${workflow}"`,
      );
    return found;
  }
  if (affectedOptionOf(context) !== undefined)
    return (await affectedOf(context, loaded, own, trigger)).suites;
  if (flagOption(context.values, "all")) return own;
  return [suiteOf(context, own)];
}
