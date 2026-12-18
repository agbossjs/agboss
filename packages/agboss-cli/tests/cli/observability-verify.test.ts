/**
 * #1612 AC4 — what `verifyArtifacts` says, to the word: the exact problem and message of a missing file, of a summed
 * cluster gauge, of a rule, a panel or a metric that drifted (missing, no longer there, edited), of a file that is no
 * YAML or no JSON; and which PromQL counts as a summed cluster gauge.
 */
import { parse, stringify } from "yaml";
import { describe, expect, it } from "vitest";
import { METRICS } from "@agboss/core/internal";
import { artifactsOf, type ArtifactFile } from "../../src/observability/artifacts.js";
import type { ObservabilityArtifactInputs } from "../../src/observability/inputs.js";
import { sumsClusterGauge, verifyArtifacts } from "../../src/observability/verify-artifacts.js";

const INPUT: ObservabilityArtifactInputs = {
  applicationName: "shop-application",
  applicationVersion: "2.0.0",
  workflows: [{ name: "order-workflow", starts: ["order-workflow-start"], hasSoftLimits: true }],
  providers: [{ name: "main-model-provider", hasCircuitBreaker: true, hasRateLimit: true }],
  models: ["m/a"],
  rags: [{ name: "docs-rag", reranker: "docs-reranker" }],
  channels: ["slack-channel"],
  metrics: METRICS,
};

const FRESH = artifactsOf(INPUT);
const RULES = "prometheus-rules.yaml";
const DASHBOARD = "grafana-dashboard.json";
const COLLECTOR = "otel-collector.yaml";

/** What is read: the fresh files, but for the ones `changed` says another text of. */
const readWith =
  (changed: Partial<Record<ArtifactFile, string | undefined>>) =>
  (file: ArtifactFile): string | undefined =>
    file in changed ? changed[file] : FRESH[file];

const problemsOf = (changed: Partial<Record<ArtifactFile, string | undefined>>) =>
  verifyArtifacts(INPUT, readWith(changed));

interface Rule {
  record?: string;
  alert?: string;
  expr: string;
}
interface Rules {
  groups: { rules: Rule[] }[];
}
const editRules = (change: (rules: Rules) => void): string => {
  const rules = parse(FRESH[RULES]) as Rules;
  change(rules);
  return stringify(rules);
};

describe("#1612 AC4: the problems of the committed artifacts, word for word", () => {
  it("fresh files are no problem; the same data in another key order and another layout are none either", () => {
    const reordered = JSON.stringify(
      JSON.parse(FRESH[DASHBOARD], (_key, value: unknown) =>
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).reverse())
          : value,
      ),
    );

    expect(problemsOf({})).toEqual([]);
    expect(problemsOf({ [DASHBOARD]: reordered })).toEqual([]);
    expect(problemsOf({ [RULES]: stringify(parse(FRESH[RULES])) })).toEqual([]);
  });

  it("a file that is not there is `artifact-missing`, named; the others are still read", () => {
    expect(problemsOf({ [COLLECTOR]: undefined, [RULES]: undefined })).toEqual([
      {
        code: "observability.artifact-missing",
        file: COLLECTOR,
        message: "otel-collector.yaml is missing",
      },
      {
        code: "observability.artifact-missing",
        file: RULES,
        message: "prometheus-rules.yaml is missing",
      },
    ]);
  });

  it("a summed cluster gauge of a rule is named with its expression, and is a drift too", () => {
    const text = editRules((rules) => {
      const rule = rules.groups
        .flatMap((group) => group.rules)
        .find((one) => one.alert === "AgbossPauseNoticesDead");
      if (rule !== undefined) rule.expr = "sum(agboss_cluster_pauses_notices_dead) > 0";
    });

    const problems = problemsOf({ [RULES]: text });

    expect(problems[0]).toEqual({
      code: "observability.invalid-cluster-aggregation",
      file: RULES,
      message:
        'prometheus-rules.yaml: "sum(agboss_cluster_pauses_notices_dead) > 0" sums an agboss_cluster_* gauge: every replica reports the same value, so the sum is multiplied by the replica count — use max',
    });
    expect(problems.map((problem) => problem.code)).toEqual([
      "observability.invalid-cluster-aggregation",
      "observability.artifact-drift",
    ]);
  });

  it("a panel of the dashboard that sums a cluster gauge is found in a target's expression, wherever it nests", () => {
    const dashboard = JSON.parse(FRESH[DASHBOARD]) as {
      panels: { targets?: { expr: string }[] }[];
    };
    const panel = dashboard.panels.find((one) => (one.targets?.length ?? 0) > 0);
    if (panel?.targets?.[0] !== undefined)
      panel.targets[0].expr = "sum (agboss_cluster_children_queued)";

    const problems = problemsOf({ [DASHBOARD]: JSON.stringify(dashboard) });

    expect(problems[0]).toEqual({
      code: "observability.invalid-cluster-aggregation",
      file: DASHBOARD,
      message:
        'grafana-dashboard.json: "sum (agboss_cluster_children_queued)" sums an agboss_cluster_* gauge: every replica reports the same value, so the sum is multiplied by the replica count — use max',
    });
  });

  it("the collector config is not read for expressions: an `expr` there is no rule", () => {
    const collector = `${FRESH[COLLECTOR]}\nextra:\n  expr: sum(agboss_cluster_x)\n`;

    expect(problemsOf({ [COLLECTOR]: collector }).map((problem) => problem.code)).toEqual([
      "observability.artifact-drift",
    ]);
  });

  it("an expression that is not a string is no expression, a string that is no `expr` is none either, a null is nothing", () => {
    const rules = editRules((all) => {
      (all as unknown as { extra: unknown }).extra = {
        expr: { sum: 1 },
        list: [{ expr: 3 }, null],
        none: null,
        summary: "sum(agboss_cluster_a)",
      };
    });

    expect(problemsOf({ [RULES]: rules })).toEqual([
      {
        code: "observability.artifact-drift",
        file: RULES,
        message:
          "prometheus-rules.yaml differs from what the application and the metric catalog generate (a value was edited)",
      },
    ]);
  });

  it("every missing name and every extra one is listed, comma separated; `metric_names` that is no list names nothing", () => {
    const gone = editRules((rules) => {
      for (const group of rules.groups)
        group.rules = group.rules.filter(
          (rule) => rule.alert !== "AgbossSpendBurn" && rule.alert !== "AgbossUnattestedBuild",
        );
      rules.groups[0]?.rules.push(
        { alert: "AgbossOldA", expr: "vector(1)" },
        { alert: "AgbossOldB", expr: "vector(1)" },
      );
    });
    const collector = FRESH[COLLECTOR].replace(
      /metric_names:\n(?: +- .*\n)+/,
      "metric_names: not-a-list\n",
    );

    expect(problemsOf({ [RULES]: gone })[0]?.message).toBe(
      "prometheus-rules.yaml is out of date (missing: AgbossUnattestedBuild, AgbossSpendBurn; not in the application any more: AgbossOldA, AgbossOldB)",
    );
    const drift = problemsOf({ [COLLECTOR]: collector });
    expect(drift).toHaveLength(1);
    expect(drift[0]?.message).toMatch(
      /^otel-collector\.yaml is out of date \(missing: agboss\.cluster\.children\.oldest_queued\.age, agboss\.cluster\.children\.queued, /,
    );
  });

  it("a name key whose value is no text names nothing: what it holds is walked into", () => {
    const rules = editRules((all) => {
      (all as unknown as { extra: unknown }).extra = { title: { nested: 1 }, alert: ["a"] };
    });

    expect(problemsOf({ [RULES]: rules })[0]?.message).toBe(
      "prometheus-rules.yaml differs from what the application and the metric catalog generate (a value was edited)",
    );
  });

  it("a text that is YAML but no JSON is not a valid dashboard", () => {
    expect(problemsOf({ [DASHBOARD]: "title: a" })[0]?.message).toBe(
      "grafana-dashboard.json is not valid JSON",
    );
  });

  it("a rule that is gone is named as missing; a rule that is new is named as not in the application any more", () => {
    const gone = editRules((rules) => {
      for (const group of rules.groups)
        group.rules = group.rules.filter((rule) => rule.alert !== "AgbossSpendBurn");
    });
    const added = editRules((rules) => {
      rules.groups[0]?.rules.push({ alert: "AgbossOld", expr: "vector(1)" });
    });
    const both = editRules((rules) => {
      for (const group of rules.groups)
        group.rules = group.rules.filter((rule) => rule.record !== "agboss:demand:slots");
      rules.groups[0]?.rules.push({ alert: "AgbossOld", expr: "vector(1)" });
    });

    expect(problemsOf({ [RULES]: gone })).toEqual([
      {
        code: "observability.artifact-drift",
        file: RULES,
        message: "prometheus-rules.yaml is out of date (missing: AgbossSpendBurn)",
      },
    ]);
    expect(problemsOf({ [RULES]: added })[0]?.message).toBe(
      "prometheus-rules.yaml is out of date (not in the application any more: AgbossOld)",
    );
    expect(problemsOf({ [RULES]: both })[0]?.message).toBe(
      "prometheus-rules.yaml is out of date (missing: agboss:demand:slots; not in the application any more: AgbossOld)",
    );
  });

  it("a panel title and a collector metric name are what a dashboard and a collector config drift by", () => {
    const dashboard = JSON.parse(FRESH[DASHBOARD]) as { panels: { title: string }[] };
    const dropped = dashboard.panels.pop()?.title ?? "";
    const collector = FRESH[COLLECTOR].replace(/ *- agboss\.instance\.models\.calls\n/, "");

    expect(problemsOf({ [DASHBOARD]: JSON.stringify(dashboard) })[0]?.message).toBe(
      `grafana-dashboard.json is out of date (missing: ${dropped})`,
    );
    expect(problemsOf({ [COLLECTOR]: collector })[0]?.message).toBe(
      "otel-collector.yaml is out of date (missing: agboss.instance.models.calls)",
    );
  });

  it("a value edited where no name changed is a drift that says so", () => {
    const text = FRESH[RULES].replace("> 900", "> 9000");

    expect(problemsOf({ [RULES]: text })).toEqual([
      {
        code: "observability.artifact-drift",
        file: RULES,
        message:
          "prometheus-rules.yaml differs from what the application and the metric catalog generate (a value was edited)",
      },
    ]);
  });

  it("a file that is no JSON, and one that is no YAML, are a drift naming the format", () => {
    expect(problemsOf({ [DASHBOARD]: "{ not json" })).toEqual([
      {
        code: "observability.artifact-drift",
        file: DASHBOARD,
        message: "grafana-dashboard.json is not valid JSON",
      },
    ]);
    expect(problemsOf({ [RULES]: "a: [unclosed" })).toEqual([
      {
        code: "observability.artifact-drift",
        file: RULES,
        message: "prometheus-rules.yaml is not valid YAML",
      },
    ]);
    expect(problemsOf({ [COLLECTOR]: "a: [unclosed" })[0]?.message).toBe(
      "otel-collector.yaml is not valid YAML",
    );
  });
});

describe("#1612 AC4: which PromQL sums a cluster gauge", () => {
  it.each([
    ["sum(agboss_cluster_a)", true],
    ["sum (agboss_cluster_a)", true],
    ["sum by (a, b) (agboss_cluster_a)", true],
    ["sum by(a)(agboss_cluster_a)", true],
    ["sum without (a) (agboss_cluster_a)", true],
    ["1 + sum(agboss_cluster_a)", true],
    ["sum(agboss_cluster_a) / sum(agboss_cluster_b)", true],
    ["sum(max(agboss_cluster_a) + agboss_cluster_b)", true],
    ["sum(max by (a) (agboss_cluster_a) + max(agboss_cluster_b) + agboss_cluster_c)", true],
    ["sum(f(agboss_cluster_a))", true],
    ["max(agboss_cluster_a)", false],
    ["sum(max(agboss_cluster_a))", false],
    ["sum(min(agboss_cluster_a))", false],
    ["sum(avg(agboss_cluster_a))", false],
    ["sum(group(agboss_cluster_a))", false],
    ["sum(max by (a) (agboss_cluster_a))", false],
    ["sum(max without (a) (agboss_cluster_a))", false],
    ["sum(max (agboss_cluster_a))", false],
    ["sum(max(agboss_cluster_a) + max(agboss_cluster_b))", false],
    ["sum(max(agboss_cluster_a)) + sum(max(agboss_cluster_b))", false],
    ["sum(agboss_instance_a)", false],
    ["sum(agboss_instance_a) + max(agboss_cluster_b)", false],
    ["consum(agboss_cluster_a)", false],
    ["sum(agboss_cluster_a", true],
    ["sum(agboss_cluster_)", true],
    ["agboss_cluster_a", false],
    ["sum  by (a) (agboss_cluster_a)", true],
    ["sum by(a)(agboss_cluster_a)", true],
    ["sum(max  by (a) (agboss_cluster_a))", false],
    ["sum(max by(a)(agboss_cluster_a))", false],
    ["sum(max without(a)(agboss_cluster_a))", false],
    ["sum(f(max(agboss_cluster_a)))", false],
    ["max(sum(agboss_cluster_a))", true],
    ["max by (a) (sum by (b) (agboss_cluster_a))", true],
    ["sum(rate(agboss_instance_a[5m])) / max(agboss_cluster_a)", false],
    ["sum by (agboss_cluster_a) (x)", false],
    ["avg(agboss_cluster_a) + agboss_cluster_b", false],
    ["sum", false],
    ["", false],
  ])("%s → %s", (expr, summed) => {
    expect(sumsClusterGauge(expr)).toBe(summed);
  });
});
