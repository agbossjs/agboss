import { counter, histogram } from "./metric-specs.js";

/** The metrics of the distribution of finished root executions (#1550); part of `METRICS`. */

/** The bounds, in seconds, of the active time of an execution: 100 ms to an hour (#1550). */
export const EXECUTION_DURATION_BUCKETS: readonly number[] = [
  0.1, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1800, 3600,
];
/** The bounds of the output tokens of an execution (#1550). */
export const EXECUTION_TOKEN_BUCKETS: readonly number[] = [
  100, 500, 1000, 2000, 5000, 10000, 50000, 100000, 500000,
];
/** The bounds, in USD, of the spend of an execution (#1550). */
export const EXECUTION_SPEND_BUCKETS: readonly number[] = [
  0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 50,
];

export const EXECUTION_METRICS = {
  executionActiveDuration: histogram(
    "agboss.instance.executions.active_duration",
    "s",
    "Active time of the root executions that finished on the instance (#1550): their wall time without the time a human or a channel was asked, by workflow and start",
    ["workflow", "start"],
    EXECUTION_DURATION_BUCKETS,
  ),
  executionOutputTokens: histogram(
    "agboss.instance.executions.output_tokens",
    "{token}",
    "Output tokens billed by the root executions that finished on the instance (#1550), the whole tree, by workflow and start",
    ["workflow", "start"],
    EXECUTION_TOKEN_BUCKETS,
  ),
  executionSpend: histogram(
    "agboss.instance.executions.spend",
    "USD",
    "Spend of the root executions that finished on the instance (#1550), the whole tree, by workflow and start",
    ["workflow", "start"],
    EXECUTION_SPEND_BUCKETS,
  ),
  executionSoftLimitExceeded: counter(
    "agboss.instance.executions.soft_limit_exceeded",
    "{execution}",
    "Finished root executions that went past a soft limit of their workflow (#1550, never a failure), by workflow, start and dimension (duration, output-tokens, usd)",
    ["workflow", "start", "dimension"],
  ),
} as const;
