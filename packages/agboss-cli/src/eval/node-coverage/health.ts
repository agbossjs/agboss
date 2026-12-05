import { percentile } from "./stats.js";
import { figuresOf, isApproved, rateOf, seenOf, sumOf, visitsOf, type Seen } from "./seen.js";
import type {
  CohortSlice,
  CoverageSuite,
  HealthDelta,
  NodeHealth,
  RunCounts,
  SuiteEvidence,
} from "./model.js";

/** What the cases that visited a node cost and how they went: runs, spend, time, retries, cohorts, and the change against the baseline (#867). */

export function runsOf(visited: readonly Seen[]): RunCounts {
  const evidence = visited.flatMap((seen) => seen.evidence ?? []);
  const skipped = sumOf(evidence.map((one) => one.skipped));
  return {
    planned: sumOf(evidence.map((one) => one.planned)),
    executed: sumOf(evidence.map((one) => one.executed)),
    skipped,
    passAtKUnknown: evidence.filter((one) => one.passAtK === "unknown").length,
    isStabilityIncomplete: skipped > 0 || evidence.some((one) => one.passHatK === "unknown"),
  };
}

export function healthOf(visited: readonly Seen[], node: string): NodeHealth {
  const figures = visited.flatMap((seen) => figuresOf(seen, node) ?? []);
  const latencies = figures.flatMap((one) => one.latencyMs ?? []);
  const measured = figures.filter((one) => one.retries !== undefined);
  const measuredVisits = sumOf(measured.map((one) => one.visits));
  const split = figures.filter((one) => one.inputTokens !== undefined);
  return {
    usd: Number(sumOf(figures.map((one) => one.usd)).toFixed(6)),
    tokens: sumOf(figures.map((one) => one.tokens)),
    inputTokens: split.length === 0 ? null : sumOf(split.map((one) => one.inputTokens ?? 0)),
    outputTokens: split.length === 0 ? null : sumOf(split.map((one) => one.outputTokens ?? 0)),
    visits: sumOf(figures.map((one) => one.visits)),
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    retryRate: rateOf(sumOf(measured.map((one) => one.retries ?? 0)), measuredVisits),
    judgeRetryRate: rateOf(sumOf(measured.map((one) => one.judgeRetries ?? 0)), measuredVisits),
  };
}

/** The pass rate of each cohort over the approved cases that visited the node. */
export function slicesOf(
  visited: readonly Seen[],
  previous: ReadonlyMap<string, number | null>,
): readonly CohortSlice[] {
  const cohorts = new Map<string, { cases: number; executed: number; passed: number }>();
  for (const seen of visited.filter(isApproved)) {
    const { evidence } = seen;
    if (evidence === undefined) continue;
    for (const cohort of evidence.cohorts) {
      const tally = cohorts.get(cohort) ?? { cases: 0, executed: 0, passed: 0 };
      tally.cases += 1;
      tally.executed += evidence.executed;
      tally.passed += evidence.passed;
      cohorts.set(cohort, tally);
    }
  }
  return [...cohorts]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([cohort, tally]) => {
      const passRate = rateOf(tally.passed, tally.executed);
      const before = previous.get(cohort);
      return {
        cohort,
        ...tally,
        passRate,
        passRateDelta:
          passRate === null || before === undefined || before === null
            ? null
            : Number((passRate - before).toFixed(4)),
      };
    });
}

export function previousRatesOf(
  previous: readonly SuiteEvidence[],
  suites: readonly CoverageSuite[],
  node: string,
): ReadonlyMap<string, number | null> {
  const visited = seenOf(suites, previous).filter(
    (seen) => isApproved(seen) && visitsOf(seen, node) > 0,
  );
  return new Map(slicesOf(visited, new Map()).map((slice) => [slice.cohort, slice.passRate]));
}

export function deltaOf(
  health: NodeHealth,
  previous: readonly SuiteEvidence[] | undefined,
  suites: readonly CoverageSuite[],
  node: string,
): HealthDelta | null {
  if (previous === undefined) return null;
  const before = healthOf(
    seenOf(suites, previous).filter((seen) => visitsOf(seen, node) > 0),
    node,
  );
  if (before.visits === 0) return null;
  return {
    usd: Number((health.usd - before.usd).toFixed(6)),
    tokens: health.tokens - before.tokens,
    latencyP95Ms:
      health.latencyP95Ms === null || before.latencyP95Ms === null
        ? null
        : health.latencyP95Ms - before.latencyP95Ms,
  };
}
