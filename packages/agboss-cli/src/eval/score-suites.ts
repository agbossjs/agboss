import {
  loadEvalSuites,
  traceScorerOf,
  type BuiltApplication,
  type FoundEvalSuite,
  type TraceScorer,
} from "@agboss/core/internal";
import type { Class } from "@agboss/core";
import { flagOption, loadOptions, textOption, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { isNodeSuite } from "./run-shared.js";

/** The suites `eval score-traces` scores against (#865): which, and as scorers on the built application. */

export const COMMAND = "eval score-traces";

/** A suite of a workflow, ready to score its executions. */
export type SuiteScorer = TraceScorer & { readonly found: FoundEvalSuite };

/** How many of `--suite`, `--workflow` and `--all` were given: at most one may be. */
function refuseSeveral(context: CommandContext): void {
  const given = [
    textOption(context.values, "suite") === undefined ? undefined : "suite",
    textOption(context.values, "workflow") === undefined ? undefined : "workflow",
    flagOption(context.values, "all") ? "all" : undefined,
  ].filter((one) => one !== undefined);
  if (given.length > 1)
    throw usageError(
      COMMAND,
      "usage.option-value",
      `options --${given.join(", --")} cannot be given together: name the suite (--suite), the workflow whose suites score (--workflow), or every suite (--all)`,
    );
}

/** The suites to score against: the one named, those of a workflow, every one, or the only one. */
function chosenOf(
  context: CommandContext,
  suites: readonly FoundEvalSuite[],
): readonly FoundEvalSuite[] {
  refuseSeveral(context);
  const own = suites.filter((found) => !isNodeSuite(found));
  const names = own.map((found) => found.name).join(", ") || "none";
  const suite = textOption(context.values, "suite");
  if (suite !== undefined) {
    const found = own.find((one) => one.name === suite);
    if (found !== undefined) return [found];
    throw new CliError(
      "usage",
      "eval.unknown-suite",
      `no eval suite of a workflow named "${suite}" — its suites (eval-suites/*.eval-suite.ts): ${names}`,
    );
  }
  if (own.length === 0)
    throw new CliError(
      "usage",
      "eval.no-suites",
      "the application has no eval suite of a workflow (eval-suites/*.eval-suite.ts): there is nothing to score against",
    );
  const isNamed =
    textOption(context.values, "workflow") !== undefined || flagOption(context.values, "all");
  if (!isNamed && own.length > 1)
    throw new CliError(
      "usage",
      "eval.unknown-suite",
      `the application has ${String(own.length)} eval suites: name one with --suite, the workflow's with --workflow, or all with --all — its suites: ${names}`,
    );
  return own;
}

/** The suites to score against, loaded. */
export async function suitesOf(
  context: CommandContext,
  application: Class,
): Promise<readonly FoundEvalSuite[]> {
  return chosenOf(context, await loadEvalSuites(application, loadOptions(context)));
}

/** The scorers of the chosen suites on the built application, those of `--workflow` only. */
export function scorersOf(
  context: CommandContext,
  built: BuiltApplication,
  chosen: readonly FoundEvalSuite[],
): readonly SuiteScorer[] {
  const workflow = textOption(context.values, "workflow");
  const scorers = chosen
    .map((found) => ({ ...traceScorerOf(built, found.suite), found }))
    .filter((scorer) => workflow === undefined || scorer.workflow === workflow);
  if (scorers.length === 0)
    throw new CliError(
      "usage",
      "eval.unknown-suite",
      `no eval suite runs the workflow "${workflow ?? ""}"`,
    );
  return scorers;
}
