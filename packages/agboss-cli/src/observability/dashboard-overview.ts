import type { MetricSpec } from "@agboss/core/internal";
import type { PanelSpec } from "./dashboard-panels.js";
import {
  alternation,
  clusterMetrics,
  seriesNameOf,
  type ObservabilityArtifactInputs,
} from "./inputs.js";

/** The panels of the cluster gauges: each `agboss.cluster.*` metric of the catalog, `max`ed over the replicas. */
export function clusterPanels(input: ObservabilityArtifactInputs): readonly PanelSpec[] {
  return clusterMetrics(input).map((spec: MetricSpec) => {
    const by = spec.labels.length === 0 ? "" : ` by (${spec.labels.join(", ")})`;
    return {
      title: spec.name,
      unit: spec.unit === "s" ? "s" : "short",
      targets: [
        {
          expr: `max${by} (${seriesNameOf(spec)})`,
          legend:
            spec.labels.length === 0
              ? spec.name
              : spec.labels.map((label) => `{{${label}}}`).join(" "),
        },
      ],
    };
  });
}

export function overviewPanels(input: ObservabilityArtifactInputs): readonly PanelSpec[] {
  const selector =
    input.workflows.length === 0
      ? ""
      : `{workflow=~"${alternation(input.workflows.map((workflow) => workflow.name))}"}`;
  return [
    {
      title: "Executions ended by outcome",
      unit: "ops",
      targets: [
        {
          expr: `sum by (workflow, outcome) (rate(agboss_instance_executions_ended_total${selector}[5m]))`,
          legend: "{{workflow}} {{outcome}}",
        },
      ],
    },
    {
      title: "Spend of finished executions (USD per hour)",
      unit: "currencyUSD",
      targets: [
        {
          expr: `sum by (workflow) (rate(agboss_instance_executions_spend_USD_sum${selector}[5m])) * 3600`,
          legend: "{{workflow}}",
        },
      ],
    },
    {
      title: "Unattested builds",
      unit: "short",
      targets: [
        {
          expr: 'count(agboss_instance_build{attested="false"}) or vector(0)',
          legend: "unattested",
        },
      ],
    },
  ];
}
