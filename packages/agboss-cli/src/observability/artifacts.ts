import { buildGrafanaDashboard } from "./grafana-dashboard.js";
import type { ObservabilityArtifactInputs } from "./inputs.js";
import { buildOtelCollectorConfig } from "./otel-collector.js";
import { buildPrometheusRules } from "./prometheus-rules.js";

/** The three generated files, by name. */
export const ARTIFACT_FILES = [
  "otel-collector.yaml",
  "prometheus-rules.yaml",
  "grafana-dashboard.json",
] as const;
export type ArtifactFile = (typeof ARTIFACT_FILES)[number];

/** What `agboss observability generate` writes for the inputs. */
export function artifactsOf(
  input: ObservabilityArtifactInputs,
): Readonly<Record<ArtifactFile, string>> {
  return {
    "otel-collector.yaml": buildOtelCollectorConfig(input),
    "prometheus-rules.yaml": buildPrometheusRules(input),
    "grafana-dashboard.json": buildGrafanaDashboard(input),
  };
}
