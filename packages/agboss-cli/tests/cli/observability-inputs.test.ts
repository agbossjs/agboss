/**
 * #1612 AC3 — the inputs of the artifacts: the series name a metric has on a scrape, which metrics are the cluster's,
 * the order the artifacts are made in, the escaping of a name in a PromQL regular expression, and what a datasource
 * adds to the facts of an application.
 */
import { describe, expect, it } from "vitest";
import { METRICS } from "@agboss/core/internal";
import {
  alternation,
  clusterMetrics,
  hasMetric,
  inputsOf,
  seriesNameOf,
  sortedMetrics,
  type ObservabilityArtifactInputs,
} from "../../src/observability/inputs.js";

const spec = (name: string, kind = METRICS.modelCalls.kind, unit = "{call}") => ({
  name,
  kind,
  unit,
  description: name,
  labels: [],
});

const withMetrics = (names: readonly string[]): ObservabilityArtifactInputs => ({
  applicationName: "a",
  applicationVersion: "1",
  workflows: [],
  providers: [],
  models: [],
  rags: [],
  channels: [],
  schedules: [],
  metrics: Object.fromEntries(names.map((name, index) => [`k${String(index)}`, spec(name)])),
});

describe("#1612 AC3: the series of a metric", () => {
  it("dots are underscores, a unit that is a word is appended, an annotation is not, a counter ends `_total`", () => {
    expect(seriesNameOf(spec("agboss.instance.a.b", METRICS.modelCalls.kind, "s"))).toBe(
      "agboss_instance_a_b_seconds_total",
    );
    expect(seriesNameOf(spec("agboss.instance.a", METRICS.modelTtft.kind, "s"))).toBe(
      "agboss_instance_a_seconds",
    );
    expect(seriesNameOf(spec("agboss.instance.spend", METRICS.modelSpend.kind, "USD"))).toBe(
      "agboss_instance_spend_USD_total",
    );
    expect(seriesNameOf(spec("agboss.cluster.q", METRICS.modelCircuitState.kind, "{x}"))).toBe(
      "agboss_cluster_q",
    );
  });
});

describe("#1612 AC3: which metrics there are, and in what order", () => {
  it("the catalog is asked by metric name, not by its key", () => {
    const input = withMetrics(["agboss.instance.a"]);

    expect(hasMetric(input, "agboss.instance.a")).toBe(true);
    expect(hasMetric(input, "k0")).toBe(false);
    expect(hasMetric(input, "agboss.instance.b")).toBe(false);
  });

  it("the metrics are in the order of their names, whatever the order of the catalog", () => {
    const input = withMetrics(["agboss.instance.c", "agboss.cluster.a", "agboss.instance.b"]);

    expect(sortedMetrics(input).map((one) => one.name)).toEqual([
      "agboss.cluster.a",
      "agboss.instance.b",
      "agboss.instance.c",
    ]);
  });

  it("the cluster's are those that begin `agboss.cluster.`, sorted", () => {
    const input = withMetrics([
      "agboss.instance.cluster.x",
      "agboss.cluster.b",
      "agboss.clusters.z",
      "agboss.cluster.a",
      "agboss.cluster",
      "x.agboss.cluster.y",
    ]);

    expect(clusterMetrics(input).map((one) => one.name)).toEqual([
      "agboss.cluster.a",
      "agboss.cluster.b",
    ]);
  });
});

describe("#1612 AC3: names in a PromQL regular expression", () => {
  it("are joined by `|`, each with every special character escaped", () => {
    expect(alternation(["a", "b-c"])).toBe("a|b-c");
    expect(alternation(["only"])).toBe("only");
    expect(alternation([])).toBe("");
    expect(alternation(["a.b", "c|d", "e*f", "g+h", "i?j", "k^l", "m$n"])).toBe(
      "a\\.b|c\\|d|e\\*f|g\\+h|i\\?j|k\\^l|m\\$n",
    );
    expect(alternation(["{a}", "(b)", "[c]", "d\\e"])).toBe("\\{a\\}|\\(b\\)|\\[c\\]|d\\\\e");
  });
});

describe("#1612 AC3: the inputs of an application", () => {
  const facts = {
    applicationName: "a",
    applicationVersion: "1",
    workflows: [],
    providers: [],
    models: [],
    rags: [],
    channels: [],
    schedules: [],
  };

  it("are its facts and the catalog; the datasource is there only when one was given", () => {
    const plain = inputsOf(facts);
    const named = inputsOf(facts, "prom-1");

    expect(plain.metrics).toBe(METRICS);
    expect(Object.keys(plain)).not.toContain("prometheusDatasourceUid");
    expect(named.prometheusDatasourceUid).toBe("prom-1");
    expect(named.applicationName).toBe("a");
  });
});

describe("#1612 AC3: the panels of a section", () => {
  it("a panel's targets are lettered A, B, C in order, each with its legend and datasource", async () => {
    const { sectionOf } = await import("../../src/observability/grafana-dashboard.js");
    const datasource = { type: "prometheus", uid: "p" };

    const [row, panel] = sectionOf(
      "Section",
      [
        {
          title: "Two lines",
          unit: "ops",
          targets: [
            { expr: "a", legend: "first" },
            { expr: "b", legend: "second" },
            { expr: "c", legend: "third" },
          ],
        },
      ],
      { id: 10, y: 4 },
      datasource,
    ) as { targets?: { refId: string; expr: string; legendFormat: string }[] }[];

    expect(row).toMatchObject({ id: 10, type: "row", title: "Section" });
    expect(
      panel?.targets?.map((target) => [target.refId, target.expr, target.legendFormat]),
    ).toEqual([
      ["A", "a", "first"],
      ["B", "b", "second"],
      ["C", "c", "third"],
    ]);
  });
});
