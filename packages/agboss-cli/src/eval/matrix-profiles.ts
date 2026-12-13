import type { CommandContext } from "../cli/context.js";
import { textOption } from "../cli/context.js";
import { usageError } from "../cli/errors.js";

/** The profiles of `agboss eval matrix --profiles <base,cand1[,cand2…]>` (#1476). */

/** The command a usage error names. */
export const commandOf = (): string => "eval matrix";

/** The least profiles a matrix compares: the base and one candidate. */
export const MIN_PROFILES = 2;

/**
 * `--profiles a,b,c`: the first is the base, every other is compared with it. Each name is what `--profile` takes (a
 * profile of `src/config/`, or `a+b` layered); no name empty, none twice, at least two — else a usage error before the
 * application is loaded, so a mistake costs nothing.
 */
export function profilesOf(context: CommandContext): readonly string[] {
  const given = textOption(context.values, "profiles");
  if (given === undefined)
    throw usageError(
      commandOf(),
      "usage.option-missing",
      "option --profiles is required: the base profile first, then the candidates (--profiles prod,candidate)",
    );
  const names = given.split(",").map((name) => name.trim());
  if (names.some((name) => name === ""))
    throw usageError(
      commandOf(),
      "usage.option-value",
      `option --profiles needs profile names separated by commas, got "${given}"`,
    );
  const twice = names.find((name, at) => names.indexOf(name) !== at);
  if (twice !== undefined)
    throw usageError(
      commandOf(),
      "usage.option-value",
      `option --profiles names "${twice}" twice: a matrix compares distinct profiles`,
    );
  if (names.length < MIN_PROFILES)
    throw usageError(
      commandOf(),
      "usage.option-value",
      `option --profiles needs at least ${String(MIN_PROFILES)} profiles (the base and a candidate), got "${given}"`,
    );
  return names;
}

/**
 * The context one profile of the matrix runs under: `--profile` is that profile, and the Judge Gate's verdict cache is off
 * (`--judge-gate-ttl 0`). The cache is keyed by the judge's source, never by the model a profile gives it, so a verdict
 * reached for the base's judge model must never stand for a candidate's.
 */
export function profileContextOf(context: CommandContext, profile: string): CommandContext {
  return { ...context, values: { ...context.values, profile, "judge-gate-ttl": "0" } };
}
