import type { ChaosOptions, EvalRunOptions, FoundEvalSuite } from "@agboss/core/internal";
import { EvalRunMode, EvalTier } from "@agboss/core/eval";
import { usd, type Usd } from "@agboss/core/units";
import { flagOption, textOption, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";

/** The options of `agboss eval run` (#396, #864), each read before anything is loaded or built: a usage error costs nothing. */

export const COMMAND = "eval run";

/** The command a usage error names: `eval plan` and `eval score-traces` read the same options as `eval run`. */
const commandOf = (context: CommandContext): string => {
  const [verb] = context.positionals;
  if (
    verb === "plan" ||
    verb === "score-traces" ||
    verb === "variants" ||
    verb === "calibrate" ||
    verb === "certify" ||
    verb === "matrix" ||
    verb === "shadow-replay"
  )
    return `eval ${verb}`;
  return COMMAND;
};

/** `--runs <k>`: a whole number from 1; none without it (the suite's or the mode's k runs). */
export function runsOf(context: CommandContext): number | undefined {
  const given = textOption(context.values, "runs");
  if (given === undefined) return undefined;
  const runs = Number(given);
  if (Number.isInteger(runs) && runs >= 1) return runs;
  throw usageError(
    commandOf(context),
    "usage.option-value",
    `option --runs needs a whole number from 1, got "${given}"`,
  );
}

/** `--mode <fast-gate|stability>`: the fast gate by default. */
export function modeOf(context: CommandContext): EvalRunMode {
  const given = textOption(context.values, "mode");
  if (given === undefined) return EvalRunMode.FastGate;
  const mode = new Map<string, EvalRunMode>(
    Object.values(EvalRunMode).map((known) => [known, known]),
  ).get(given);
  if (mode !== undefined) return mode;
  throw usageError(
    commandOf(context),
    "usage.option-value",
    `option --mode needs ${Object.values(EvalRunMode).join(" or ")}, got "${given}"`,
  );
}

/** `--metamorphic` / `--no-metamorphic`: none without either (the mode decides). */
export function metamorphicOf(context: CommandContext): boolean | undefined {
  const on = flagOption(context.values, "metamorphic");
  const off = flagOption(context.values, "no-metamorphic");
  if (on && off)
    throw usageError(
      commandOf(context),
      "usage.option-value",
      "options --metamorphic and --no-metamorphic cannot be given together",
    );
  if (on) return true;
  return off ? false : undefined;
}

/** `--tier <core|full>`: every case (`full`) by default; `core` runs the core cases and writes the `core` section only. */
export function tierOf(context: CommandContext): EvalTier {
  const given = textOption(context.values, "tier");
  if (given === undefined) return EvalTier.Full;
  const tier = new Map<string, EvalTier>(
    Object.values(EvalTier).map((known) => [known, known]),
  ).get(given);
  if (tier !== undefined) return tier;
  throw usageError(
    commandOf(context),
    "usage.option-value",
    `option --tier needs ${Object.values(EvalTier).join(" or ")}, got "${given}"`,
  );
}

/** `--max-spend <usd>`: a number from 0; none without it. */
export function maxSpendOf(context: CommandContext): Usd | undefined {
  const given = textOption(context.values, "max-spend");
  if (given === undefined) return undefined;
  const limit = Number(given);
  if (given.trim() !== "" && Number.isFinite(limit) && limit >= 0) return usd(limit);
  throw usageError(
    commandOf(context),
    "usage.option-value",
    `option --max-spend needs an amount in USD from 0, got "${given}"`,
  );
}

/** `--max-tokens <n>`: a whole number from 0; none without it. */
export function maxTokensOf(context: CommandContext): number | undefined {
  const given = textOption(context.values, "max-tokens");
  if (given === undefined) return undefined;
  const limit = Number(given);
  if (given.trim() !== "" && Number.isInteger(limit) && limit >= 0) return limit;
  throw usageError(
    commandOf(context),
    "usage.option-value",
    `option --max-tokens needs a whole number from 0, got "${given}"`,
  );
}

/** `--concurrency <N>`: how many cases run at once, a whole number from 1 (default 1). */
export function concurrencyOf(context: CommandContext, chaos: ChaosOptions | undefined): number {
  const given = textOption(context.values, "concurrency");
  if (given === undefined) return 1;
  const count = Number(given);
  if (!Number.isInteger(count) || count < 1)
    throw usageError(
      commandOf(context),
      "usage.option-value",
      `option --concurrency needs a whole number from 1, got "${given}"`,
    );
  // the failures of a seed are drawn call by call: two cases at once would draw them in another order each run
  if (count > 1 && chaos !== undefined)
    throw usageError(
      commandOf(context),
      "usage.option-value",
      "option --chaos needs --concurrency 1: its seed draws the failures call by call, and cases at once would draw them in an order of their own",
    );
  return count;
}

/** The suite `--suite` names — optional when the application has one. */
export function suiteOf(
  context: CommandContext,
  suites: readonly FoundEvalSuite[],
): FoundEvalSuite {
  const given = textOption(context.values, "suite");
  const names = suites.map((found) => found.name).join(", ") || "none";
  if (given === undefined && suites.length === 1 && suites[0] !== undefined) return suites[0];
  const found = suites.find((suite) => suite.name === given);
  if (found !== undefined) return found;
  const what =
    given === undefined
      ? `the application has ${String(suites.length)} eval suites: name one with --suite`
      : `no eval suite named "${given}"`;
  throw new CliError(
    "usage",
    "eval.unknown-suite",
    `${what} — its suites (eval-suites/*.eval-suite.ts): ${names}`,
  );
}

/** How the suite runs: k, the mode, the profile for the header, the chaos it was built with, the variants, the limits. */
export function runOptionsOf(
  context: CommandContext,
  runs: number | undefined,
  chaos: ChaosOptions | undefined,
): EvalRunOptions {
  const profile = textOption(context.values, "profile");
  const metamorphic = metamorphicOf(context);
  const maxSpendUsd = maxSpendOf(context);
  const maxTokens = maxTokensOf(context);
  return {
    mode: modeOf(context),
    tier: tierOf(context),
    ...(runs === undefined ? {} : { runs }),
    ...(profile === undefined ? {} : { profile }),
    ...(chaos === undefined ? {} : { chaos }),
    ...(metamorphic === undefined ? {} : { metamorphic }),
    ...(maxSpendUsd === undefined ? {} : { maxSpendUsd }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}
