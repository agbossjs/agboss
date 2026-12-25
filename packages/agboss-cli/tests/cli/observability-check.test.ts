/**
 * #1612 AC4 — `agboss observability check`: offline, the committed artifacts against what the application and the metric
 * catalog generate now. Exit 0 when they match (key order and formatting do not matter), exit 3 with
 * `[observability.artifact-missing]`, `[observability.invalid-cluster-aggregation]` (a rule or a panel that sums an
 * `agboss_cluster_*` gauge) or `[observability.artifact-drift]` (what drifted, and the command that fixes it).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { METRICS } from "@agboss/core/internal";
import { artifactsOf } from "../../src/observability/artifacts.js";
import { sumsClusterGauge, verifyArtifacts } from "../../src/observability/verify-artifacts.js";
import type { ObservabilityArtifactInputs } from "../../src/observability/inputs.js";
import { agboss } from "./agboss.js";

const FLOW_PATTERNS = fileURLToPath(
  new URL("../../../../examples/flow-patterns/", import.meta.url),
);
const DESK = ["--application", "src/desk.application.ts"];

interface Failed {
  readonly ok: boolean;
  readonly error?: { code: string; exitCode: number; message: string; nextCommand?: string };
  readonly result?: { problems: { code: string; file: string }[] };
}

describe("#1612 AC4: agboss observability check on flow-patterns' desk application", () => {
  let dir = "";
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "agboss-observability-check-"));
    await agboss(["observability", "generate", "--out-dir", dir, ...DESK], FLOW_PATTERNS);
  }, 60_000);

  const check = async (): Promise<{ code: number; body: Failed }> => {
    const call = await agboss(
      ["observability", "check", "--dir", dir, "--json", ...DESK],
      FLOW_PATTERNS,
    );
    return { code: call.code, body: JSON.parse(call.stdout) as Failed };
  };
  const edit = (file: string, change: (text: string) => string): (() => void) => {
    const path = join(dir, file);
    const original = readFileSync(path, "utf8");
    writeFileSync(path, change(original));
    return () => {
      writeFileSync(path, original);
    };
  };

  it("fresh artifacts: exit 0", async () => {
    expect(await check()).toMatchObject({ code: 0, body: { ok: true } });
  });

  it("a deleted file: exit 3, [observability.artifact-missing], the generate command", async () => {
    const path = join(dir, "grafana-dashboard.json");
    const original = readFileSync(path, "utf8");
    rmSync(path);

    const { code, body } = await check();

    writeFileSync(path, original);
    expect(code).toBe(3);
    expect(body.error).toMatchObject({ code: "observability.artifact-missing", exitCode: 3 });
    expect(body.error?.nextCommand).toContain("agboss observability generate --out-dir");
  });

  it("max(agboss_cluster_children_queued) changed to sum(…): exit 3, [observability.invalid-cluster-aggregation], though it is a drift too", async () => {
    const restore = edit("prometheus-rules.yaml", (text) =>
      text.replace("max(agboss_cluster_children_queued)", "sum(agboss_cluster_children_queued)"),
    );

    const { code, body } = await check();

    restore();
    expect(code).toBe(3);
    expect(body.error?.code).toBe("observability.invalid-cluster-aggregation");
    expect(body.result?.problems.map((problem) => problem.code)).toEqual(
      expect.arrayContaining([
        "observability.invalid-cluster-aggregation",
        "observability.artifact-drift",
      ]),
    );
  });

  it("a panel of the dashboard that sums a cluster gauge is refused the same way", async () => {
    const restore = edit("grafana-dashboard.json", (text) =>
      text.replace("max (agboss_cluster_children_queued)", "sum (agboss_cluster_children_queued)"),
    );

    const { body } = await check();

    restore();
    expect(body.error?.code).toBe("observability.invalid-cluster-aggregation");
  });

  it("an edited threshold: exit 3, [observability.artifact-drift] naming the file and the fix", async () => {
    const restore = edit("prometheus-rules.yaml", (text) => text.replace("> 900", "> 9000"));

    const { code, body } = await check();

    restore();
    expect(code).toBe(3);
    expect(body.error).toMatchObject({ code: "observability.artifact-drift", exitCode: 3 });
    expect(body.error?.message).toContain("prometheus-rules.yaml");
    expect(body.error?.nextCommand).toContain("--force");
  });

  it("a workflow of the application missing from the committed dashboard: drift", async () => {
    const restore = edit("grafana-dashboard.json", (text) =>
      text.replaceAll("desk-workflow", "old-workflow"),
    );

    const { body } = await check();

    restore();
    expect(body.error?.code).toBe("observability.artifact-drift");
  });

  it("a collector config of an older catalog (a metric missing) is a drift naming it", async () => {
    const restore = edit("otel-collector.yaml", (text) =>
      text.replace(/ *- agboss\.instance\.models\.calls\n/, ""),
    );

    const { body } = await check();

    restore();
    expect(body.error).toMatchObject({ code: "observability.artifact-drift" });
    expect(body.error?.message).toContain("agboss.instance.models.calls");
  });

  it("another order of the keys and another layout of the same data are no drift", async () => {
    const restore = edit("grafana-dashboard.json", (text) => JSON.stringify(JSON.parse(text)));

    const { code } = await check();

    restore();
    expect(code).toBe(0);
  });

  it("a file that is no YAML or no JSON is a drift, not a crash", async () => {
    const restore = edit("grafana-dashboard.json", () => "{ not json");

    const { code, body } = await check();

    restore();
    expect(code).toBe(3);
    expect(body.error?.code).toBe("observability.artifact-drift");
  });

  it("--dir is required", async () => {
    expect((await agboss(["observability", "check", ...DESK], FLOW_PATTERNS)).code).toBe(2);
  });
});

describe("#1612 AC4: what counts as a summed cluster gauge", () => {
  it.each([
    ["sum(agboss_cluster_children_queued)", true],
    ["sum by (reason) (agboss_cluster_executions_oldest_held_age_seconds)", true],
    ["sum without (instance) (agboss_cluster_x)", true],
    ["sum(rate(agboss_cluster_x[5m]))", true],
    ["max(agboss_cluster_children_queued)", false],
    ["sum(max by (reason) (agboss_cluster_x))", false],
    ["sum(max(agboss_cluster_x)) + sum(agboss_cluster_y)", true],
    ["sum by (workflow) (rate(agboss_instance_executions_ended_total[5m]))", false],
    ["sum(agboss_instance_a) + max(agboss_cluster_b)", false],
    ["summary(agboss_cluster_x)", false],
  ])("%s → %s", (expr, summed) => {
    expect(sumsClusterGauge(expr)).toBe(summed);
  });

  const INPUT: ObservabilityArtifactInputs = {
    applicationName: "a",
    applicationVersion: "1",
    workflows: [],
    providers: [],
    models: [],
    rags: [],
    channels: [],
    schedules: [],
    metrics: METRICS,
  };

  it("every file read as present and fresh: no problem; none given: three missing", () => {
    const fresh = artifactsOf(INPUT);
    expect(verifyArtifacts(INPUT, (file) => fresh[file])).toEqual([]);
    expect(verifyArtifacts(INPUT, () => undefined).map((problem) => problem.code)).toEqual([
      "observability.artifact-missing",
      "observability.artifact-missing",
      "observability.artifact-missing",
    ]);
  });
});
