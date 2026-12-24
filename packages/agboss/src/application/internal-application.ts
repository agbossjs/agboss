/** The assembled application and what the CLI's tools read off it (internal, #1612): its declared facts and the metric catalog. */
export { withApplicationEnv } from "./application-env.js";
export { applicationOf, type AssembledApplication } from "./assemble.js";
export { observabilityFactsOf, type ObservabilityFacts } from "./observability-facts.js";
export { METRICS, MetricKind, type MetricSpec } from "../metrics/metric-catalog.js";
export {
  openExecutionStream,
  serveExecutionSse,
  type OpenedExecutionStream,
} from "./execution-stream-open.js";
export { keepsNoRecords } from "../infrastructure/execution-history-export.js";
// #1689: the stores that stop the GC of fence rows, what `agboss doctor` shows
export { fenceGcBlockersOfInstance } from "./fence-gc-blockers.js";
