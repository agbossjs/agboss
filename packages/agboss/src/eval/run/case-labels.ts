import type { EvalCase } from "../suite/cases.js";
import { cohortsOf } from "../suite/cohorts.js";
import { EvalTier, tierOf } from "../suite/tier.js";
import type { EvalCaseReport } from "./report.js";

/** The cases a run covers: `EvalTier.Core` the core ones, `EvalTier.Full` (default) every one (#864). */
export const casesOfTier = (
  cases: readonly EvalCase[],
  tier: EvalTier | undefined,
): readonly EvalCase[] =>
  tier === EvalTier.Core ? cases.filter((written) => tierOf(written) === EvalTier.Core) : cases;

/** What a case's report carries besides its runs: its tier, its cohorts, its invariant flag (#864). */
export const labelsOf = (
  suite: {
    readonly slices?: Readonly<Record<string, string>> | undefined;
    readonly tenant?: unknown;
    readonly execution?: unknown;
  },
  written: EvalCase,
): Pick<EvalCaseReport, "tier" | "cohorts" | "isInvariant"> => ({
  tier: tierOf(written),
  cohorts: cohortsOf(suite, written),
  ...(written.isInvariant === true ? { isInvariant: true } : {}),
});
