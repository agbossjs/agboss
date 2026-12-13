/** The shapes of the metric catalog and the constructors of its entries (#485). */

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

export const gauge = (name: string, unit: string, description: string): MetricSpec => ({
  name,
  kind: MetricKind.ObservableGauge,
  unit,
  description,
  labels: [],
});

export const counter = (
  name: string,
  unit: string,
  description: string,
  labels: readonly string[],
): MetricSpec => ({ name, kind: MetricKind.Counter, unit, description, labels });

export const histogram = (
  name: string,
  unit: string,
  description: string,
  labels: readonly string[],
  buckets: readonly number[],
): MetricSpec => ({ name, kind: MetricKind.Histogram, unit, description, labels, buckets });
