import { alternation, hasMetric, type ObservabilityArtifactInputs } from "./inputs.js";
import { clusterPanels, overviewPanels } from "./dashboard-overview.js";

/** What a panel shows, before it is placed on the grid. */
export interface PanelSpec {
  readonly title: string;
  readonly unit: string;
  readonly targets: readonly { readonly expr: string; readonly legend: string }[];
}

function modelPanels(input: ObservabilityArtifactInputs): readonly PanelSpec[] {
  const scoped =
    input.providers.length === 0
      ? ""
      : `{provider=~"${alternation(input.providers.map((provider) => provider.name))}"}`;
  const panels: PanelSpec[] = [
    {
      title: "Model calls by provider and outcome",
      unit: "ops",
      targets: [
        {
          expr: `sum by (provider, outcome) (rate(agboss_instance_models_calls_total${scoped}[5m]))`,
          legend: "{{provider}} {{outcome}}",
        },
      ],
    },
    {
      title: "Time to first token, p95",
      unit: "s",
      targets: [{ expr: "agboss:models:ttft_p95", legend: "{{provider}} {{model}}" }],
    },
    {
      title: "Model spend rate (USD per second)",
      unit: "currencyUSD",
      targets: [{ expr: "agboss:models:spend_rate_usd5m", legend: "{{provider}} {{model}}" }],
    },
    {
      title: "Tokens by kind",
      unit: "short",
      targets: [
        {
          expr: `sum by (provider, kind) (rate(agboss_instance_models_tokens_total${scoped}[5m]))`,
          legend: "{{provider}} {{kind}}",
        },
      ],
    },
    {
      title: "Calls waiting for a provider's rate limit",
      unit: "short",
      targets: [
        {
          expr: `sum by (provider) (agboss_instance_models_queue_waiting${scoped})`,
          legend: "{{provider}}",
        },
      ],
    },
  ];
  return [...panels, ...breakerPanels(input, scoped)];
}

/** The breaker's panel, for an application whose providers have one. */
function breakerPanels(input: ObservabilityArtifactInputs, scoped: string): readonly PanelSpec[] {
  return input.providers.some((provider) => provider.hasCircuitBreaker)
    ? [
        {
          title: "Circuit breaker state (1 = the state the provider is in)",
          unit: "short",
          targets: [
            {
              expr: `max by (provider, state) (agboss_cluster_models_circuit_state${scoped})`,
              legend: "{{provider}} {{state}}",
            },
          ],
        },
      ]
    : [];
}

function ragPanels(input: ObservabilityArtifactInputs): readonly PanelSpec[] {
  const names = alternation(input.rags.map((rag) => rag.name));
  const panels: PanelSpec[] = [
    {
      title: "Retrievals by outcome",
      unit: "ops",
      targets: [
        {
          expr: `sum by (rag, outcome) (rate(agboss_instance_rag_retrievals_total{rag=~"${names}"}[5m]))`,
          legend: "{{rag}} {{outcome}}",
        },
      ],
    },
    {
      title: "Empty retrievals ratio",
      unit: "percentunit",
      targets: [{ expr: "agboss:rag:empty_ratio5m", legend: "{{rag}}" }],
    },
  ];
  const reranked = input.rags.filter((rag) => rag.reranker !== undefined);
  if (reranked.length > 0)
    panels.push({
      title: "Reranks by outcome",
      unit: "ops",
      targets: [
        {
          expr: `sum by (rag, reranker, outcome) (rate(agboss_instance_rag_reranks_total{rag=~"${alternation(reranked.map((rag) => rag.name))}"}[5m]))`,
          legend: "{{rag}} {{reranker}} {{outcome}}",
        },
      ],
    });
  return panels;
}

function channelPanels(input: ObservabilityArtifactInputs): readonly PanelSpec[] {
  return [
    {
      title: "Channel deliveries by kind and outcome",
      unit: "ops",
      targets: [
        {
          expr: `sum by (channel, kind, outcome) (rate(agboss_instance_channels_deliveries_total{channel=~"${alternation(input.channels)}"}[5m]))`,
          legend: "{{channel}} {{kind}} {{outcome}}",
        },
      ],
    },
    {
      title: "Inbound channel events by outcome",
      unit: "ops",
      targets: [
        {
          expr: "sum by (channel, transport, outcome) (rate(agboss_instance_channels_inbound_total[5m]))",
          legend: "{{channel}} {{transport}} {{outcome}}",
        },
      ],
    },
  ];
}

function schedulePanels(input: ObservabilityArtifactInputs): readonly PanelSpec[] {
  const scoped = `{schedule=~"${alternation(input.schedules)}"}`;
  return [
    {
      title: "Scheduled executions started",
      unit: "ops",
      targets: [
        {
          expr: `sum by (schedule) (rate(agboss_instance_schedules_fired_total${scoped}[5m]))`,
          legend: "{{schedule}}",
        },
      ],
    },
    {
      title: "Schedule slots that started nothing, by reason",
      unit: "ops",
      targets: [
        {
          expr: `sum by (schedule, reason) (rate(agboss_instance_schedules_skipped_total${scoped}[5m]))`,
          legend: "{{schedule}} {{reason}}",
        },
      ],
    },
  ];
}

/** The sections of the dashboard: what the application declares decides which are there. */
export function sectionsOf(
  input: ObservabilityArtifactInputs,
): readonly (readonly [string, readonly PanelSpec[]])[] {
  return [
    ["Overview", overviewPanels(input)],
    ["Model providers", hasMetric(input, "agboss.instance.models.calls") ? modelPanels(input) : []],
    ["Knowledge bases", input.rags.length === 0 ? [] : ragPanels(input)],
    ["Schedules", input.schedules.length === 0 ? [] : schedulePanels(input)],
    ["Channels", input.channels.length === 0 ? [] : channelPanels(input)],
    ["Cluster (max over the replicas)", clusterPanels(input)],
  ];
}
