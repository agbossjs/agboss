import {
  byName,
  METRICS,
  MetricKind,
  type MetricSpec,
  type ObservabilityFacts,
} from "@agboss/core/internal";

/**
 * What the operational artifacts of an application are generated from (#1612): the names its code
 * declares (workflows, providers, models, knowledge bases, channels) and the `METRICS` catalog. Pure data,
 * so `agboss deploy helm` (#1627) builds the same artifacts from it.
 */
export interface ObservabilityArtifactInputs {
  readonly applicationName: string;
  readonly applicationVersion: string;
  readonly workflows: readonly {
    readonly name: string;
    readonly starts: readonly string[];
    readonly hasSoftLimits: boolean;
  }[];
  readonly providers: readonly {
    readonly name: string;
    readonly hasCircuitBreaker: boolean;
    readonly hasRateLimit: boolean;
  }[];
  readonly models: readonly string[];
  readonly rags: readonly { readonly name: string; readonly reranker?: string }[];
  readonly channels: readonly string[];
  readonly schedules: readonly string[];
  readonly metrics: Readonly<Record<string, MetricSpec>>;
  /** The Grafana datasource of the dashboard: default `${DS_PROMETHEUS}`, an input of the import. */
  readonly prometheusDatasourceUid?: string;
}

export const DEFAULT_DATASOURCE = "${DS_PROMETHEUS}";

/** The inputs of an application's facts and the catalog as it is. */
export function inputsOf(
  facts: ObservabilityFacts,
  prometheusDatasourceUid?: string,
): ObservabilityArtifactInputs {
  return {
    ...facts,
    metrics: METRICS,
    ...(prometheusDatasourceUid === undefined ? {} : { prometheusDatasourceUid }),
  };
}

const UNIT_WORD: Readonly<Record<string, string>> = { s: "seconds", USD: "USD" };

/**
 * The series a Prometheus scrape of the OpenTelemetry exporter shows for a metric: `.` → `_`, a unit that is no
 * `{annotation}` appended, a counter's `_total`; a histogram's base name (its `_bucket`, `_sum`, `_count` follow).
 */
export function seriesNameOf(spec: MetricSpec): string {
  const base = spec.name.replaceAll(".", "_");
  const unit = UNIT_WORD[spec.unit];
  const named = unit === undefined ? base : `${base}_${unit}`;
  return spec.kind === MetricKind.Counter ? `${named}_total` : named;
}

/** Whether the catalog has the metric. */
export const hasMetric = (input: ObservabilityArtifactInputs, name: string): boolean =>
  Object.values(input.metrics).some((spec) => spec.name === name);

/** The catalog's metrics in name order: what every artifact is made from, so its text is the same on every run. */
export const sortedMetrics = (input: ObservabilityArtifactInputs): readonly MetricSpec[] =>
  Object.values(input.metrics).sort((a, b) => byName(a.name, b.name));

/** The cluster gauges: every one aggregated with `max`, never `sum` (a replica count would multiply it). */
export const clusterMetrics = (input: ObservabilityArtifactInputs): readonly MetricSpec[] =>
  sortedMetrics(input).filter((spec) => spec.name.startsWith("agboss.cluster."));

/** A regular expression over names that alternates them, escaped for PromQL. */
export const alternation = (names: readonly string[]): string =>
  names.map((name) => name.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
