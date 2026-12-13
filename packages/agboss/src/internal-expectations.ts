/** The expected cost and latency of a start (#1550): what `agboss executions stats`, `check --stats` and `describe --stats` read. */
export {
  computeStartExpectations,
  sampleOfRecord,
  type ExpectationSample,
} from "./describe/expected-bounds.js";
export {
  EXPECTATION_STATS_KIND,
  expectationSnapshotOf,
  type ExpectationStatsSnapshot,
} from "./describe/expected-snapshot.js";
export {
  expectationOfStart,
  expectedReportLines,
  type WorstCaseTotals,
} from "./describe/expected-report.js";
export { assemblySnapshotHashOf } from "./describe/assembly-snapshot.js";
export { MIN_SAMPLES, percentilesOf } from "./eval/percentile.js";
