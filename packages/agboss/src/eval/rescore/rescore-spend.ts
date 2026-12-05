import type { EvalCheckResult } from "../run/report.js";

/** The tokens a set of checks used: what `--max-tokens` counts of a rescore. */
export const runTokensOfChecks = (checks: readonly EvalCheckResult[]): number =>
  checks.reduce((sum, check) => sum + (check.spentTokens ?? 0), 0);
