import { counter, labelledGauge, type MetricSpec } from "./metric-spec.js";

/** The answers of tools that were withheld from their models (#1763). */
export const WITHHELD_METRICS = {
  toolAnswersWithheld: counter(
    "agboss.instance.pii.tool_answers_withheld",
    "{call}",
    "Tool calls that ran and whose answer was withheld because something failed on it (#1763), by workflow and tool",
    ["workflow", "tool"],
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;

/** The hold policy's metrics (#1552), beside 0.1.2's `agboss.cluster.executions.held`: per reason, the oldest age, what it did. */
export const HOLD_METRICS = {
  heldExecutionsByReason: labelledGauge(
    "agboss.cluster.executions.held.by_reason",
    "{execution}",
    "Execution trees the framework holds now, by hold reason, over the whole application (#1552; aggregate with max)",
    ["reason"],
  ),
  oldestHeldExecutionAge: labelledGauge(
    "agboss.cluster.executions.oldest_held.age",
    "s",
    "How long the oldest tree held for each reason has been held, over the whole application (#1552; aggregate with max)",
    ["reason"],
  ),
  holdPolicyActions: counter(
    "agboss.instance.holds.policy_actions",
    "{action}",
    "What the hold policy did on its own (#1552): auto-lift, ttl-cancel, escalation or ask-again, by workflow, reason and outcome",
    ["workflow", "reason", "action", "outcome"],
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;
