/**
 * #1612 AC3 — `agboss observability generate`: the Collector config, the Prometheus rules and the Grafana dashboard of
 * the application, byte-identical on every run, made of what it declares (workflows, providers, models, knowledge bases,
 * channels) and of the metric catalog; every `agboss_cluster_*` gauge aggregated with `max`, every `agboss_instance_*`
 * metric with `sum`; an existing file that differs is never overwritten without `--force` (exit 4).
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { METRICS } from "@agboss/core/internal";
import { artifactsOf, ARTIFACT_FILES } from "../../src/observability/artifacts.js";
import { sumsClusterGauge } from "../../src/observability/verify-artifacts.js";
import { buildGrafanaDashboard } from "../../src/observability/grafana-dashboard.js";
import { buildPrometheusRules } from "../../src/observability/prometheus-rules.js";
import { buildOtelCollectorConfig } from "../../src/observability/otel-collector.js";
import { seriesNameOf, type ObservabilityArtifactInputs } from "../../src/observability/inputs.js";
import { agboss, envelope } from "./agboss.js";

const FLOW_PATTERNS = fileURLToPath(
  new URL("../../../../examples/flow-patterns/", import.meta.url),
);
const DESK = ["--application", "src/desk.application.ts"];
const dirOf = (): string => mkdtempSync(join(tmpdir(), "agboss-observability-"));

const INPUT: ObservabilityArtifactInputs = {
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
  schedules: ["digest-schedule"],
  metrics: METRICS,
};

const rulesOf = (text: string) =>
  (
    parse(text) as { groups: { rules: { record?: string; alert?: string; expr: string }[] }[] }
  ).groups.flatMap((group) => group.rules);

describe("#1612 AC3: the artifacts of the inputs", () => {
  it("the same inputs are the same bytes, three times", () => {
    expect(artifactsOf(INPUT)).toEqual(artifactsOf({ ...INPUT }));
    expect(buildGrafanaDashboard(INPUT)).toBe(buildGrafanaDashboard(INPUT));
    expect(buildPrometheusRules(INPUT)).toBe(buildPrometheusRules(INPUT));
    expect(buildOtelCollectorConfig(INPUT)).toBe(buildOtelCollectorConfig(INPUT));
    expect(ARTIFACT_FILES).toEqual([
      "otel-collector.yaml",
      "prometheus-rules.yaml",
      "grafana-dashboard.json",
    ]);
  });

  it("no wall-clock time: no timestamp in any file", () => {
    for (const text of Object.values(artifactsOf(INPUT)))
      expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
  });

  it("the collector config passes only the catalog's metrics and names the application", () => {
    const config = parse(buildOtelCollectorConfig(INPUT)) as {
      processors: Record<
        string,
        {
          metrics?: { include: { metric_names: string[] } };
          attributes?: { key: string; value: string }[];
        }
      >;
      service: { pipelines: { metrics: { processors: string[]; exporters: string[] } } };
    };
    expect(config.processors["filter/agboss"]?.metrics?.include.metric_names).toEqual(
      Object.values(METRICS)
        .map((spec) => spec.name)
        .sort(),
    );
    expect(config.processors["resource/agboss"]?.attributes).toEqual([
      { key: "service.name", value: "shop-application", action: "upsert" },
      { key: "service.version", value: "2.0.0", action: "upsert" },
    ]);
    expect(config.service.pipelines.metrics.exporters).toEqual(["prometheus"]);
  });

  it("the rules: the documented alerts and recording rules, a cluster gauge with max and never sum", () => {
    const rules = rulesOf(buildPrometheusRules(INPUT));
    const names = rules.map((rule) => rule.record ?? rule.alert);
    expect(names).toEqual(
      expect.arrayContaining([
        "agboss:demand:slots",
        "agboss:cluster:idle",
        "agboss:models:spend_rate_usd5m",
        "agboss:models:error_ratio5m",
        "agboss:models:ttft_p95",
        "agboss:rag:empty_ratio5m",
        "AgbossUnattestedBuild",
        "AgbossExecutionHeldTooLong",
        "AgbossPauseNoticesDead",
        "AgbossModelCircuitOpen",
        "AgbossStoreCallTimeouts",
        "AgbossUnknownModelCosts",
        "AgbossChannelPollFailures",
        "AgbossSoftLimitBreachSpike",
        "AgbossSpendBurn",
        "AgbossWorkflowFailureRatio",
      ]),
    );
    const byName = Object.fromEntries(rules.map((rule) => [rule.record ?? rule.alert, rule.expr]));
    expect(byName.AgbossModelCircuitOpen).toBe(
      'max by (provider) (agboss_cluster_models_circuit_state{state="open"}) == 1',
    );
    expect(byName.AgbossExecutionHeldTooLong).toBe(
      "max by (reason) (agboss_cluster_executions_oldest_held_age_seconds) > 900",
    );
    expect(byName.AgbossPauseNoticesDead).toBe("max(agboss_cluster_pauses_notices_dead) > 0");
    expect(byName.AgbossUnattestedBuild).toBe('agboss_instance_build{attested="false"} == 1');
    expect(byName.AgbossStoreCallTimeouts).toBe(
      "sum by (contract, operation) (rate(agboss_instance_store_calls_timed_out_total[5m])) > 0",
    );
    expect(byName.AgbossSoftLimitBreachSpike).toContain('workflow=~"order-workflow"');
    expect(byName.AgbossSoftLimitBreachSpike).not.toContain("refund-workflow");
    expect(byName.AgbossChannelPollFailures).toContain('channel=~"slack-channel"');
    for (const rule of rules) expect(sumsClusterGauge(rule.expr), rule.expr).toBe(false);
  });

  it("derives agboss:cluster:idle from demand slots when root demand metrics are absent", () => {
    const withoutRoots: ObservabilityArtifactInputs = {
      ...INPUT,
      metrics: Object.fromEntries(
        Object.entries(METRICS).filter(
          ([, spec]) =>
            spec.name !== "agboss.cluster.roots.unleased" &&
            spec.name !== "agboss.cluster.wake_demand",
        ),
      ),
    };
    const byName = Object.fromEntries(
      rulesOf(buildPrometheusRules(withoutRoots)).map((rule) => [
        rule.record ?? rule.alert,
        rule.expr,
      ]),
    );
    expect(byName["agboss:cluster:idle"]).toBe("agboss:demand:slots == bool 0");
  });

  it("every instance metric the rules read is `sum`med, every cluster one `max`ed, and each is a series the catalog has", () => {
    const series = new Set(
      Object.values(METRICS).flatMap((spec) => {
        const base = seriesNameOf(spec);
        return [base, `${base}_bucket`, `${base}_sum`, `${base}_count`];
      }),
    );
    for (const rule of rulesOf(buildPrometheusRules(INPUT))) {
      for (const used of rule.expr.match(/agboss_(?:instance|cluster)_[a-zA-Z_]+/g) ?? []) {
        expect(series.has(used), `${used} in ${rule.expr}`).toBe(true);
        if (used.startsWith("agboss_cluster_")) expect(rule.expr).toMatch(/\bmax\b/);
        else expect(rule.expr).not.toMatch(/\bmax\b/);
      }
    }
  });

  it("the series names are the exporter's: dots to underscores, `s` as seconds, USD kept, `_total` on a counter", () => {
    expect(seriesNameOf(METRICS.modelTtft)).toBe("agboss_instance_models_ttft_seconds");
    expect(seriesNameOf(METRICS.modelSpend)).toBe("agboss_instance_models_spend_USD_total");
    expect(seriesNameOf(METRICS.modelCalls)).toBe("agboss_instance_models_calls_total");
    expect(seriesNameOf(METRICS.modelCircuitState)).toBe("agboss_cluster_models_circuit_state");
  });

  it("the dashboard: the declared parts have their rows; with no RAG, no channel and no schedule there are none; every cluster gauge is a `max` panel", () => {
    const rows = (input: ObservabilityArtifactInputs): string[] =>
      (
        JSON.parse(buildGrafanaDashboard(input)) as { panels: { type: string; title: string }[] }
      ).panels
        .filter((panel) => panel.type === "row")
        .map((panel) => panel.title);
    expect(rows(INPUT)).toEqual([
      "Overview",
      "Model providers",
      "Knowledge bases",
      "Schedules",
      "Channels",
      "Cluster (max over the replicas)",
    ]);
    expect(rows({ ...INPUT, rags: [], channels: [], schedules: [] })).toEqual([
      "Overview",
      "Model providers",
      "Cluster (max over the replicas)",
    ]);
    const text = buildGrafanaDashboard(INPUT);
    for (const spec of Object.values(METRICS).filter((one) =>
      one.name.startsWith("agboss.cluster."),
    ))
      expect(text).toContain(seriesNameOf(spec));
    const exprs = (
      JSON.parse(text) as { panels: { targets?: { expr: string }[] }[] }
    ).panels.flatMap((panel) => (panel.targets ?? []).map((target) => target.expr));
    for (const expr of exprs) expect(sumsClusterGauge(expr), expr).toBe(false);
    expect(text).toContain("${DS_PROMETHEUS}");
    expect(buildGrafanaDashboard({ ...INPUT, prometheusDatasourceUid: "prom-1" })).toContain(
      '"uid": "prom-1"',
    );
  });

  it("a gauge a later wave adds to the catalog is rendered with max in the rules' sibling dashboard and the collector", () => {
    const added = {
      ...INPUT,
      metrics: {
        ...METRICS,
        later: {
          name: "agboss.cluster.roots.queued",
          kind: METRICS.noticesDead.kind,
          unit: "{root}",
          description: "queued roots",
          labels: [],
        },
      },
    };
    expect(buildGrafanaDashboard(added)).toContain("max (agboss_cluster_roots_queued)");
    expect(buildOtelCollectorConfig(added)).toContain("agboss.cluster.roots.queued");
  });
});

describe("#1612 AC3: agboss observability generate", () => {
  it("writes the three files of flow-patterns' desk application, byte-identical on a second run, nothing changed", async () => {
    const out = dirOf();

    const first = await agboss(
      ["observability", "generate", "--out-dir", out, "--json", ...DESK],
      FLOW_PATTERNS,
    );

    expect(first.code).toBe(0);
    expect(envelope(first)).toMatchObject({
      ok: true,
      command: "observability",
      result: { written: [...ARTIFACT_FILES] },
    });
    const before = ARTIFACT_FILES.map((file) => readFileSync(join(out, file), "utf8"));
    expect(before[2]).toContain("desk-workflow");
    expect(before[1]).toContain(
      "max by (reason) (agboss_cluster_executions_oldest_held_age_seconds)",
    );
    const second = await agboss(
      ["observability", "generate", "--out-dir", out, "--json", ...DESK],
      FLOW_PATTERNS,
    );
    expect(second.code).toBe(0);
    expect(envelope(second).result).toMatchObject({ written: [] });
    expect(ARTIFACT_FILES.map((file) => readFileSync(join(out, file), "utf8"))).toEqual(before);
  });

  it("a file that exists and differs is refused with exit 4 and its code, and kept; --force overwrites it", async () => {
    const out = dirOf();
    await agboss(["observability", "generate", "--out-dir", out, ...DESK], FLOW_PATTERNS);
    writeFileSync(join(out, "prometheus-rules.yaml"), "groups: []\n");

    const refused = await agboss(
      ["observability", "generate", "--out-dir", out, "--json", ...DESK],
      FLOW_PATTERNS,
    );

    expect(refused.code).toBe(4);
    expect(envelope(refused)).toMatchObject({
      ok: false,
      error: { code: "observability.output-exists", exitCode: 4 },
    });
    expect(readFileSync(join(out, "prometheus-rules.yaml"), "utf8")).toBe("groups: []\n");
    const forced = await agboss(
      ["observability", "generate", "--out-dir", out, "--force", ...DESK],
      FLOW_PATTERNS,
    );
    expect(forced.code).toBe(0);
    expect(readFileSync(join(out, "prometheus-rules.yaml"), "utf8")).toContain(
      "AgbossPauseNoticesDead",
    );
  });

  it("--out-dir is required; --prometheus-datasource reaches the dashboard", async () => {
    const missing = await agboss(["observability", "generate", ...DESK], FLOW_PATTERNS);
    expect(missing.code).toBe(2);
    const out = dirOf();
    await agboss(
      ["observability", "generate", "--out-dir", out, "--prometheus-datasource", "prom-7", ...DESK],
      FLOW_PATTERNS,
    );
    expect(readFileSync(join(out, "grafana-dashboard.json"), "utf8")).toContain('"uid": "prom-7"');
  });
});
