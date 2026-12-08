import {
  compareEvalRuns,
  driftOfCase,
  correlatedProvidersOf,
  driftOfComparison,
  unpinnedDependenciesOf,
  type DriftContext,
  type RegressedSuite,
} from "@agboss/core/internal";
import type {
  CorrelatedProvider,
  DriftClassification,
  EvalDriftAssessment,
  EvalModelUse,
  EvalRunComparison,
  EvalRunReport,
} from "@agboss/core/eval";

/**
 * Tells a regression against a baseline from a suspected provider drift (#866, decision 126). The classifier is the
 * core's; this reads what the run knows — what it ran on, who else regressed — and says it in the report. It never
 * changes an exit code: a regression stays 5.
 */

/** `component → provider/model/snapshot`, sorted: what a list of model uses ran on, as one text. */
const usesText = (uses: readonly EvalModelUse[] | undefined): string | undefined =>
  uses === undefined
    ? undefined
    : JSON.stringify(
        uses
          .map((one) =>
            JSON.stringify([one.component, one.provider, one.model, one.modelSnapshot ?? null]),
          )
          .sort(),
      );

/**
 * Whether what the run ran on changed since its baseline: the workflow's `configHash`, its models, its judges.
 * What a baseline did not keep cannot be told, and fails closed — changed, so the change and never the provider is blamed.
 */
export function runIdentityChanged(baseline: EvalRunReport, ran: EvalRunReport): boolean {
  return (
    baseline.configHash !== ran.configHash ||
    usesText(baseline.models) !== usesText(ran.models) ||
    usesText(baseline.judges) !== usesText(ran.judges)
  );
}

/** The facts the classifier reads of a run besides its passes: what is unpinned in it, and who regressed with it. */
export function driftContextOf(
  ran: EvalRunReport,
  manifestChanged: boolean,
  correlatedProviders: readonly CorrelatedProvider[],
): DriftContext {
  return {
    manifestChanged,
    unpinnedDependencies: unpinnedDependenciesOf({ models: ran.models ?? [] }),
    correlatedProviders,
    ...(ran.policy?.driftMinSamples === undefined
      ? {}
      : { minSampleCount: ran.policy.driftMinSamples }),
  };
}

/**
 * What the drift classifier says of a failed case (#866): only for a case that regressed against the baseline and whose
 * manifest is unchanged; a failure alone, with no baseline to measure it by, is told nothing.
 */
export function driftOfFailed(
  report: EvalRunReport,
  name: string,
  manifestChanged: boolean,
  correlated: readonly CorrelatedProvider[],
): DriftClassification | undefined {
  const compared = report.baseline?.cases.find((one) => one.name === name);
  if (manifestChanged || compared === undefined) return undefined;
  return driftOfCase(compared, driftContextOf(report, false, correlated))?.kind;
}

/** The comparison with the finding about it when a case regressed; as it was otherwise. */
export function withDrift(
  comparison: EvalRunComparison,
  ran: EvalRunReport,
  baseline: EvalRunReport,
  correlatedProviders: readonly CorrelatedProvider[],
): EvalRunComparison {
  const drift = driftOfComparison(
    comparison,
    driftContextOf(ran, runIdentityChanged(baseline, ran), correlatedProviders),
  );
  return drift === undefined ? comparison : { ...comparison, drift };
}

/** The suites of `--all` that regressed and what they call: the evidence that one provider moved. */
export function regressedSuitesOf(
  runs: readonly {
    readonly name: string;
    readonly baseline: EvalRunReport | undefined;
    readonly ran: EvalRunReport;
  }[],
): readonly RegressedSuite[] {
  return runs.flatMap((one) =>
    one.baseline !== undefined &&
    compareEvalRuns(one.baseline, one.ran, one.name).regressed.length > 0
      ? [
          {
            suite: one.name,
            models: (one.ran.models ?? []).map(({ provider, model }) => ({ provider, model })),
          },
        ]
      : [],
  );
}

/** The suites of `--all` that regressed against their baselines (`baselineOf`: by suite name), with what they call. */
export const regressedAmong = (
  suites: readonly { readonly name: string }[],
  ran: readonly EvalRunReport[],
  baselineOf: (suite: string) => EvalRunReport | undefined,
): readonly RegressedSuite[] =>
  regressedSuitesOf(
    ran.flatMap((report, at) => {
      const found = suites[at];
      // Stryker disable next-line ArrayDeclaration: equivalent: a string among the runs has no baseline, so it is no regressed suite
      if (found === undefined) return [];
      return [{ name: found.name, baseline: baselineOf(found.name), ran: report }];
    }),
  );

/** The correlations a suite takes part in. */
export const correlationsOf = (
  regressed: readonly RegressedSuite[],
  suite: string,
): readonly CorrelatedProvider[] =>
  correlatedProvidersOf(regressed).filter((one) => one.suites.includes(suite));

/** What the finding says, in a line a person reads next to the table. */
export function driftLines(drift: EvalDriftAssessment | undefined): string[] {
  if (drift === undefined) return [];
  const pct = (value: number): string => `${(value * 100).toFixed(0)}%`;
  const range = (one: { lower: number; upper: number }): string =>
    `${pct(one.lower)}–${pct(one.upper)}`;
  const head = `drift: ${drift.kind} (${drift.reason}) — pass rate ${range(drift.intervals.baseline)} over ${String(drift.sampleCount.baseline)} runs in the baseline, ${range(drift.intervals.candidate)} over ${String(drift.sampleCount.candidate)} now (95% intervals); a suspicion, never a proof`;
  const correlated = (drift.correlatedProviders ?? []).map(
    (one) => `  regressed together on ${one.provider}/${one.model}: ${one.suites.join(", ")}`,
  );
  const unpinned = drift.unpinnedDependencies.map(
    (one) => `  may also explain it — ${one.kind} ${one.name}: ${one.detail}`,
  );
  return [head, ...correlated, ...unpinned];
}

/** The findings of the run's suites that regressed, one each. */
export interface SuiteDrift {
  readonly suite: string;
  readonly drift: EvalDriftAssessment;
}

export const driftOfStage = (reports: readonly EvalRunReport[]): readonly SuiteDrift[] =>
  reports.flatMap((one) =>
    one.baseline?.drift === undefined ? [] : [{ suite: one.suite, drift: one.baseline.drift }],
  );
