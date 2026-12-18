import { stringify } from "yaml";
import { alternation, hasMetric, type ObservabilityArtifactInputs } from "./inputs.js";

/** One rule of the file: a recording rule or an alert. */
interface Rule {
  readonly record?: string;
  readonly alert?: string;
  readonly expr: string;
  readonly for?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly annotations?: Readonly<Record<string, string>>;
}

/** The defaults an operator edits in the generated file: the held age, in seconds, and the spend per hour. */
const HELD_TOO_LONG_SECONDS = 900;
const SPEND_BURN_USD_PER_HOUR = 100;
const FAILED_EXECUTION_RATIO = 0.2;

const alert = (
  name: string,
  expr: string,
  options: { readonly for: string; readonly severity: string; readonly summary: string },
): Rule => ({
  alert: name,
  expr,
  for: options.for,
  labels: { severity: options.severity },
  annotations: { summary: options.summary },
});

/**
 * The recording rules (#1612). A gauge of the cluster is read from the shared store, so every replica reports the
 * same figure: `max` takes it, `sum` would multiply it by the replica count; an instance counter is `sum`med.
 */
function recordingRules(input: ObservabilityArtifactInputs): readonly Rule[] {
  const rules: Rule[] = [];
  if (
    hasMetric(input, "agboss.cluster.children.queued") &&
    hasMetric(input, "agboss.cluster.children.running")
  )
    rules.push({
      record: "agboss:demand:slots",
      expr: "max(agboss_cluster_children_queued) + max(agboss_cluster_children_running)",
    });
  const hasRoots =
    hasMetric(input, "agboss.cluster.roots.unleased") &&
    hasMetric(input, "agboss.cluster.wake_demand");
  if (hasRoots)
    rules.push({
      record: "agboss:cluster:idle",
      expr: "(max(agboss_cluster_roots_unleased) + max(agboss_cluster_wake_demand)) == bool 0",
    });
  else if (rules.some((rule) => rule.record === "agboss:demand:slots"))
    rules.push({ record: "agboss:cluster:idle", expr: "agboss:demand:slots == bool 0" });
  rules.push(
    {
      record: "agboss:models:spend_rate_usd5m",
      expr: "sum by (provider, model) (rate(agboss_instance_models_spend_USD_total[5m]))",
    },
    {
      record: "agboss:models:error_ratio5m",
      expr: 'sum by (provider) (rate(agboss_instance_models_calls_total{outcome!="succeeded"}[5m])) / sum by (provider) (rate(agboss_instance_models_calls_total[5m]))',
    },
    {
      record: "agboss:models:ttft_p95",
      expr: "histogram_quantile(0.95, sum by (le, provider, model) (rate(agboss_instance_models_ttft_seconds_bucket[5m])))",
    },
  );
  if (input.rags.length > 0)
    rules.push({
      record: "agboss:rag:empty_ratio5m",
      expr: 'sum by (rag) (rate(agboss_instance_rag_retrievals_total{outcome="empty"}[5m])) / sum by (rag) (rate(agboss_instance_rag_retrievals_total[5m]))',
    });
  return rules;
}

/** The alerts every application has: they read the framework's own metrics. */
function commonAlerts(): readonly Rule[] {
  return [
    alert("AgbossUnattestedBuild", 'agboss_instance_build{attested="false"} == 1', {
      for: "5m",
      severity: "warning",
      summary: "An instance runs a build with no attestation",
    }),
    alert(
      "AgbossExecutionHeldTooLong",
      `max by (reason) (agboss_cluster_executions_oldest_held_age_seconds) > ${String(HELD_TOO_LONG_SECONDS)}`,
      { for: "5m", severity: "critical", summary: "A held execution waits longer than 15 minutes" },
    ),
    alert("AgbossPauseNoticesDead", "max(agboss_cluster_pauses_notices_dead) > 0", {
      for: "5m",
      severity: "warning",
      summary: "A pause notice mailbox is dead: nobody is told of a pause",
    }),
    alert(
      "AgbossStoreCallTimeouts",
      "sum by (contract, operation) (rate(agboss_instance_store_calls_timed_out_total[5m])) > 0",
      { for: "5m", severity: "warning", summary: "Calls to a store time out" },
    ),
    alert(
      "AgbossUnknownModelCosts",
      "sum by (workflow) (increase(agboss_instance_costs_unknown_total[15m])) > 0",
      { for: "0m", severity: "warning", summary: "Model calls of unknown cost are made" },
    ),
    alert(
      "AgbossSpendBurn",
      `sum(agboss:models:spend_rate_usd5m) * 3600 > ${String(SPEND_BURN_USD_PER_HOUR)}`,
      { for: "10m", severity: "warning", summary: "Model spend burns faster than 100 USD an hour" },
    ),
  ];
}

/** The alerts a declared part asks for: only when the application declares it. */
function declaredAlerts(input: ObservabilityArtifactInputs): readonly Rule[] {
  const rules: Rule[] = [];
  if (input.providers.some((provider) => provider.hasCircuitBreaker))
    rules.push(
      alert(
        "AgbossModelCircuitOpen",
        'max by (provider) (agboss_cluster_models_circuit_state{state="open"}) == 1',
        { for: "1m", severity: "critical", summary: "A provider's circuit breaker is open" },
      ),
    );
  if (input.workflows.length > 0) {
    const names = alternation(input.workflows.map((workflow) => workflow.name));
    rules.push(
      alert(
        "AgbossWorkflowFailureRatio",
        `sum by (workflow) (rate(agboss_instance_executions_ended_total{workflow=~"${names}",outcome="failed"}[10m])) / sum by (workflow) (rate(agboss_instance_executions_ended_total{workflow=~"${names}"}[10m])) > ${String(FAILED_EXECUTION_RATIO)}`,
        {
          for: "15m",
          severity: "warning",
          summary: "A workflow fails more than one in five executions",
        },
      ),
    );
  }
  const limited = input.workflows.filter((workflow) => workflow.hasSoftLimits);
  if (limited.length > 0)
    rules.push(
      alert(
        "AgbossSoftLimitBreachSpike",
        `sum by (workflow, dimension) (increase(agboss_instance_executions_soft_limit_exceeded_total{workflow=~"${alternation(limited.map((workflow) => workflow.name))}"}[15m])) > 0`,
        { for: "0m", severity: "warning", summary: "Executions exceed their soft limits" },
      ),
    );
  if (input.channels.length > 0)
    rules.push(
      alert(
        "AgbossChannelPollFailures",
        `sum by (channel) (increase(agboss_instance_channels_deliveries_total{channel=~"${alternation(input.channels)}",kind="poll",outcome="failed"}[10m])) > 0`,
        { for: "10m", severity: "warning", summary: "Polls of a channel fail" },
      ),
    );
  return rules;
}

/**
 * The Prometheus rules of an application (#1612): recording and alerting rules tailored to what it declares.
 * Every `agboss.cluster.*` gauge is aggregated with `max` and every `agboss.instance.*` metric with `sum`.
 * Deterministic: no time, rules in a fixed order.
 */
export function buildPrometheusRules(input: ObservabilityArtifactInputs): string {
  const groups = [
    { name: "agboss.recording", interval: "30s", rules: recordingRules(input) },
    { name: "agboss.alerts", rules: [...commonAlerts(), ...declaredAlerts(input)] },
  ];
  return `# generated by \`agboss observability generate\` for ${input.applicationName}: do not edit\n${stringify({ groups })}`;
}
