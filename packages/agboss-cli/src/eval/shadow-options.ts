import type { Usd } from "@agboss/core/units";
import { flagOption, textOption, type CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { sinceOf, tenantOf, untilOf, type Reading } from "./mine-options.js";
import { concurrencyOf, maxSpendOf, maxTokensOf } from "./run-options.js";

/**
 * The options of `agboss eval shadow-replay` (#1477), each read before anything is loaded, read or built: a usage error
 * costs nothing. A cap is required — `--max-spend` or `--max-tokens` — so nobody replays a week of traffic uncapped.
 */

export const COMMAND = "eval shadow-replay";

/** How many kept executions are replayed when `--limit` says none. */
const DEFAULT_LIMIT = 100;

export interface ShadowOptions {
  readonly profile: string | undefined;
  readonly reading: Reading;
  readonly limit: number;
  readonly sample: number;
  readonly concurrency: number;
  readonly maxSpendUsd: Usd | undefined;
  readonly maxTokens: number | undefined;
  readonly report: string | undefined;
  /** `--judges` (#726): the eval suites' judges of each replayed start on both sides. */
  readonly judges: boolean;
}

/** `--limit <N>`: a whole number from 1 (default 100). */
function limitOf(context: CommandContext): number {
  const given = textOption(context.values, "limit");
  if (given === undefined) return DEFAULT_LIMIT;
  const limit = Number(given);
  // a blank is 0, never a whole number from 1
  if (Number.isInteger(limit) && limit >= 1) return limit;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --limit needs a whole number from 1, got "${given}"`,
  );
}

/** `--sample <0..1>`: the share of the kept executions replayed (default all, the same ones on every run). */
function sampleOf(context: CommandContext): number {
  const given = textOption(context.values, "sample");
  if (given === undefined) return 1;
  const sample = Number(given);
  if (given.trim() !== "" && Number.isFinite(sample) && sample >= 0 && sample <= 1) return sample;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --sample needs a number from 0 to 1, got "${given}"`,
  );
}

/** The window: an export is a window already (no lower bound unless `--since`); the live history's last 30 days by default. */
function readingOf(context: CommandContext): Reading {
  const isFile = textOption(context.values, "records") !== undefined;
  const isSinceGiven = textOption(context.values, "since") !== undefined;
  return {
    from: isFile && !isSinceGiven ? new Date(0) : sinceOf(context, new Date()),
    to: untilOf(context),
    workflow: textOption(context.values, "workflow"),
    // a running record is read to be counted as skipped, never replayed
    includeRunning: true,
    tenantId: tenantOf(context),
  };
}

export function shadowOptionsOf(context: CommandContext): ShadowOptions {
  const options: ShadowOptions = {
    profile: textOption(context.values, "profile"),
    reading: readingOf(context),
    limit: limitOf(context),
    sample: sampleOf(context),
    concurrency: concurrencyOf(context, undefined),
    maxSpendUsd: maxSpendOf(context),
    maxTokens: maxTokensOf(context),
    report: textOption(context.values, "report"),
    judges: flagOption(context.values, "judges"),
  };
  if (options.maxSpendUsd === undefined && options.maxTokens === undefined)
    throw usageError(
      COMMAND,
      "usage.missing-option",
      "a shadow replay calls the candidate's models: cap it with --max-spend <usd> or --max-tokens <n>",
    );
  return options;
}
