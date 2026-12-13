/**
 * The metrics an application instance publishes through the OpenTelemetry `Meter` it is given
 * (#485, Wiki → Metrics): stable names, kinds, units and label keys — a contract a dashboard, a KEDA
 * trigger or an HPA reads, changed only with an announcement. Cluster values (`agboss.cluster.*`)
 * are read from the shared store and the same on every instance: aggregate them with `max`, never
 * `sum`; per-instance values (`agboss.instance.*`) with `sum`.
 */

/** How a metric is recorded. */
export enum MetricKind {
  /** A value read at each collection. */
  ObservableGauge = "observable-gauge",
  /** A count that only grows, since the instance started. */
  Counter = "counter",
  /** A distribution of measured values, in explicit buckets (`MetricSpec.buckets`). */
  Histogram = "histogram",
}

/** One metric: what a reader finds under `name`. */
export interface MetricSpec {
  readonly name: string;
  readonly kind: MetricKind;
  /** UCUM, `{…}` an annotation (dropped by the Prometheus exporter). */
  readonly unit: string;
  readonly description: string;
  /** Its label keys: each bounded by the code (enums, the application's workflow names). */
  readonly labels: readonly string[];
  /** A histogram's explicit bucket boundaries, in its unit; absent on the other kinds. */
  readonly buckets?: readonly number[];
}

const gauge = (name: string, unit: string, description: string): MetricSpec => ({
  name,
  kind: MetricKind.ObservableGauge,
  unit,
  description,
  labels: [],
});

const counter = (
  name: string,
  unit: string,
  description: string,
  labels: readonly string[],
): MetricSpec => ({ name, kind: MetricKind.Counter, unit, description, labels });

const histogram = (
  name: string,
  unit: string,
  description: string,
  labels: readonly string[],
  buckets: readonly number[],
): MetricSpec => ({ name, kind: MetricKind.Histogram, unit, description, labels, buckets });

/** The bounds, in seconds, of how long a pause waits for its answer: 1 min to 3 days (#943). */
export const TIME_TO_ANSWER_BUCKETS: readonly number[] = [60, 300, 900, 3600, 14400, 86400, 259200];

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

/** An info gauge: the value is always `1`, what it tells is in its labels. */
const info = (name: string, description: string, labels: readonly string[]): MetricSpec => ({
  name,
  kind: MetricKind.ObservableGauge,
  unit: "{build}",
  description,
  labels,
});

/** Every metric, by its role. */
export const METRICS = {
  instanceBuild: info(
    "agboss.instance.build",
    "The build the instance runs (#1461): always 1, labelled by the build's id (its manifest hash; `none` when unattested), whether it is attested and, when it is not, why (the override's reason, else `not-attested`)",
    ["build_id", "attested", "unattested_reason"],
  ),
  childrenQueued: gauge(
    "agboss.cluster.children.queued",
    "{execution}",
    "Children launched on any instance waiting to be claimed, over the whole application (aggregate with max)",
  ),
  childrenRunning: gauge(
    "agboss.cluster.children.running",
    "{execution}",
    "Children launched on any instance claimed by an instance, over the whole application (aggregate with max)",
  ),
  oldestQueued: gauge(
    "agboss.cluster.children.oldest_queued.age",
    "s",
    "How long the longest-waiting queued child has waited; 0 when none (aggregate with max)",
  ),
  slotLimit: gauge(
    "agboss.instance.step_slots.limit",
    "{slot}",
    "The instance's maxConcurrentSteps",
  ),
  slotsBusy: gauge("agboss.instance.step_slots.busy", "{slot}", "Steps at work on the instance"),
  slotsFree: gauge("agboss.instance.step_slots.free", "{slot}", "Step slots no step holds"),
  stepsWaiting: gauge(
    "agboss.instance.steps.waiting",
    "{step}",
    "Steps waiting for a step slot on the instance",
  ),
  leasesHeld: gauge(
    "agboss.instance.leases.held",
    "{lease}",
    "Execution-tree leases the instance holds: roots it moves, children it claimed",
  ),
  takeovers: counter(
    "agboss.instance.leases.takeovers",
    "{takeover}",
    "Tree leases the instance took over, by reason (recoveries: recovered, unwinding)",
    ["reason"],
  ),
  handedOver: counter(
    "agboss.instance.steps.handed_over",
    "{step}",
    "Steps the instance handed over without failing, by reason",
    ["reason"],
  ),
  executionsEnded: counter(
    "agboss.instance.executions.ended",
    "{execution}",
    "Executions that ended on the instance, children included, by workflow and outcome",
    ["workflow", "outcome"],
  ),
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
  unknownCosts: counter(
    "agboss.instance.costs.unknown",
    "{pass}",
    "Lost passes of a step whose cost is not known (a crash mid model call, run again by a recovery), counted as the instance's pass records their Unknown-cost entries — whether the execution then finishes, fails or is cancelled — by workflow",
    ["workflow"],
  ),
  unknownCostsUnrecorded: counter(
    "agboss.instance.costs.unknown_unrecorded",
    "{read}",
    "Takeovers on the instance whose read of the tree's lost passes failed, so none of their Unknown-cost entries is recorded (logged as cost.unknown-unrecorded), by workflow",
    ["workflow"],
  ),
  storeCallsTimedOut: counter(
    "agboss.instance.store_calls.timed_out",
    "{call}",
    "Store calls the instance gave up on at their bound (#928), by contract, operation, source (framework, command) and kind (leased, unleased, long)",
    ["contract", "operation", "source", "kind"],
  ),
  resumeSkippedNewerFormat: counter(
    "agboss.instance.resume.skipped_newer_format",
    "{execution}",
    "Executions the instance left to a newer build because their snapshot is of a higher format than it reads (#1465, ADR-0043): neither continued nor held; logged, throttled, as resume.newer-snapshot-format",
    [],
  ),
  compensations: counter(
    "agboss.instance.compensations",
    "{action}",
    "Automatic undo actions that ended on the instance, by workflow and outcome (its CompensationStatus)",
    ["workflow", "outcome"],
  ),
  pausesOpened: counter(
    "agboss.instance.pauses.opened",
    "{pause}",
    "Pauses whose channel the instance asked (a re-entry of a sent pause is not counted; at least once under a takeover race), by workflow, target and channel",
    ["workflow", "target", "channel"],
  ),
  pausesClosed: counter(
    "agboss.instance.pauses.closed",
    "{pause}",
    "Pauses the instance closed (answered, expired, cancelled, withdrawn, tree-ended, reassigned), by workflow, target, channel and reason",
    ["workflow", "target", "channel", "reason"],
  ),
  pausesTimeToAnswer: histogram(
    "agboss.instance.pauses.time_to_answer",
    "s",
    "How long a pause waited for a human answer, from asked to answered (an expiry's decision is not an answer), by workflow, target and channel",
    ["workflow", "target", "channel"],
    TIME_TO_ANSWER_BUCKETS,
  ),
  pausesTimeoutChanged: counter(
    "agboss.instance.pauses.timeout_changed",
    "{pause}",
    "Pause deadlines the instance changed (an operator's or a hook's extension), by workflow, target and channel",
    ["workflow", "target", "channel"],
  ),
  pausesReassigned: counter(
    "agboss.instance.pauses.reassigned",
    "{pause}",
    "Open pauses the instance moved to another assignee, by workflow and the target and channel of the replacement",
    ["workflow", "target", "channel"],
  ),
  pausesAnswersNotTaken: counter(
    "agboss.instance.pauses.answers_not_taken",
    "{pause}",
    "Answers the instance closed because no step took them, by workflow, target, channel and reason (cancelled, tree-ended)",
    ["workflow", "target", "channel", "reason"],
  ),
  pausesPollFailed: counter(
    "agboss.instance.pauses.poll_failures",
    "{poll}",
    "Polls of a channel that threw, ran past its timeout or gave an outcome the framework cannot use (#1492), by workflow, target and channel",
    ["workflow", "target", "channel"],
  ),
  executionsHeld: counter(
    "agboss.instance.executions.held",
    "{execution}",
    "Executions the instance held (#1458: the framework froze them instead of failing them; the count is expected to be zero), by workflow and reason",
    ["workflow", "reason"],
  ),
  heldExecutions: gauge(
    "agboss.cluster.executions.held",
    "{execution}",
    "Execution trees the framework holds now, over the whole application (aggregate with max)",
  ),
  noticesWaiting: gauge(
    "agboss.cluster.pauses.notices.waiting",
    "{mailbox}",
    "Pause mailboxes with notices waiting for delivery, over the whole application (aggregate with max)",
  ),
  noticesDead: gauge(
    "agboss.cluster.pauses.notices.dead",
    "{mailbox}",
    "Pause mailboxes set aside after their delivery kept failing, over the whole application (aggregate with max)",
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;

/** How an execution ended, as `agboss.instance.executions.ended` labels it. */
export enum ExecutionOutcome {
  Finished = "finished",
  Failed = "failed",
  Cancelled = "cancelled",
  Stopped = "stopped",
}
