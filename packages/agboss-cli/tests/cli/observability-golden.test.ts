/**
 * #1612 AC3 — the three generated files, byte for byte, for two applications: one that declares everything (a
 * provider with a breaker and a rate limit, models, a knowledge base with a reranker, a channel, a workflow with soft
 * limits) and one that declares almost nothing (and names its Prometheus datasource). Every word of a rule, a panel
 * and a Collector setting is a decision a dashboard or an alert depends on: a change to one is a change to a file here.
 */
import { describe, expect, it } from "vitest";
import { METRICS } from "@agboss/core/internal";
import { ARTIFACT_FILES, artifactsOf } from "../../src/observability/artifacts.js";
import type { ObservabilityArtifactInputs } from "../../src/observability/inputs.js";

const FULL: ObservabilityArtifactInputs = {
  applicationName: "shop-application",
  applicationVersion: "2.0.0",
  workflows: [
    { name: "order-workflow", starts: ["order-workflow-start"], hasSoftLimits: true },
    { name: "refund-workflow", starts: ["refund-workflow-start"], hasSoftLimits: false },
  ],
  providers: [{ name: "main-model-provider", hasCircuitBreaker: true, hasRateLimit: true }],
  models: ["m/a", "m/b"],
  rags: [{ name: "docs-rag", reranker: "docs-reranker" }],
  channels: ["slack-channel"],
  schedules: ["digest-schedule", "report-schedule"],
  metrics: METRICS,
};

const BARE: ObservabilityArtifactInputs = {
  applicationName: "bare-application",
  applicationVersion: "0.0.1",
  workflows: [{ name: "only-workflow", starts: ["only-workflow-start"], hasSoftLimits: false }],
  providers: [{ name: "plain-model-provider", hasCircuitBreaker: false, hasRateLimit: false }],
  models: [],
  rags: [{ name: "notes-rag" }],
  channels: [],
  schedules: [],
  metrics: METRICS,
  prometheusDatasourceUid: "prom-1",
};

/** An application that declares nothing, on a catalog with no model metrics and no demand gauges. */
const EMPTY: ObservabilityArtifactInputs = {
  applicationName: "empty-application",
  applicationVersion: "1.0.0",
  workflows: [],
  providers: [],
  models: [],
  rags: [],
  channels: [],
  schedules: [],
  metrics: Object.fromEntries(
    Object.entries(METRICS).filter(
      ([, spec]) =>
        !spec.name.startsWith("agboss.instance.models.") &&
        !spec.name.startsWith("agboss.cluster.children.") &&
        spec.name !== "agboss.cluster.roots.unleased" &&
        spec.name !== "agboss.cluster.wake_demand",
    ),
  ),
};

const gaugeOf = (name: string, labels: readonly string[]) => ({
  name,
  kind: METRICS.noticesDead.kind,
  unit: "{root}",
  description: name,
  labels,
});

/** The full application on a catalog a later wave extended: a cluster gauge with two labels more, and two providers. */
const LATER: ObservabilityArtifactInputs = {
  ...FULL,
  applicationName: "Later :: Application (v2)",
  providers: [
    { name: "main-model-provider", hasCircuitBreaker: false, hasRateLimit: true },
    { name: "backup-model-provider", hasCircuitBreaker: true, hasRateLimit: false },
  ],
  metrics: { ...METRICS, later: gaugeOf("agboss.cluster.later", ["queue", "tier"]) },
};

/** The full application with no provider, on a catalog that has the model metrics. */
const NO_PROVIDER: ObservabilityArtifactInputs = {
  ...FULL,
  applicationName: "no-provider-application",
  providers: [],
};

const WITHOUT_RUNNING = Object.fromEntries(
  Object.entries(METRICS).filter(
    ([, spec]) =>
      spec.name !== "agboss.cluster.children.running" && spec.name !== "agboss.cluster.wake_demand",
  ),
);

/** Half of each pair of demand gauges: the queue but not the running children, the unleased roots but not the wake demand. */
const HALF: ObservabilityArtifactInputs = {
  ...FULL,
  applicationName: "half-application",
  metrics: WITHOUT_RUNNING,
};

describe("#1612 AC3: the generated files, exactly", () => {
  describe.each([
    ["full", FULL],
    ["bare", BARE],
    ["empty", EMPTY],
    ["later", LATER],
    ["no-provider", NO_PROVIDER],
    ["half", HALF],
  ] as const)("%s", (name, input) => {
    it.each(ARTIFACT_FILES)("%s", async (file) => {
      await expect(artifactsOf(input)[file]).toMatchFileSnapshot(
        `./__file_snapshots__/observability/${name}/${file}`,
      );
    });
  });
});
