import { describe, expect, it } from "vitest";
import { checkDeployment, generateHelmChart, readDeployment } from "../../src/deploy/index.js";
import { FACTS, REQUEST, SQLITE } from "./facts.js";

describe("#1662: agboss deploy helm", () => {
  it("writes a deterministic Helm v2 chart with migration hooks and templated image/replicas", () => {
    const first = generateHelmChart(FACTS, REQUEST);
    const second = generateHelmChart(FACTS, REQUEST);

    expect(first).toEqual(second);
    expect(first.problems).toEqual([]);
    expect(first.files.map(({ path }) => path)).toEqual([
      "Chart.yaml",
      "values.yaml",
      "templates/_helpers.tpl",
      "templates/ingress-deployment.yaml",
      "templates/worker-deployment.yaml",
      "templates/migration-job.yaml",
      "ROLLOUT.md",
    ]);

    const chart = first.files.find((f) => f.path === "Chart.yaml")?.content ?? "";
    expect(chart).toContain("apiVersion: v2");
    expect(chart).toContain("name: orders-app");
    expect(chart).toContain('version: "1.2.3+build"');

    const values = first.files.find((f) => f.path === "values.yaml")?.content ?? "";
    expect(values).toContain("repository: orders");
    expect(values).toContain('tag: "1"');
    expect(values).toContain("topology: split");

    const worker =
      first.files.find((f) => f.path === "templates/worker-deployment.yaml")?.content ?? "";
    expect(worker).toContain("{{ .Values.image.repository }}");
    expect(worker).toContain("replicas: {{ .Values.roles.worker.minReplicas }}");
    expect(worker).toContain('agboss.dev/max-replicas: "{{ .Values.roles.worker.maxReplicas }}"');

    const migration =
      first.files.find((f) => f.path === "templates/migration-job.yaml")?.content ?? "";
    expect(migration).toContain('"helm.sh/hook": pre-install,pre-upgrade');
    expect(migration).toContain('"helm.sh/hook-weight": "-5"');
  });

  it("handles digest-pinned images cleanly in values.yaml", () => {
    const out = generateHelmChart(FACTS, {
      ...REQUEST,
      image: "registry.example.com/orders@sha256:deadbeef",
    });

    const values = out.files.find((f) => f.path === "values.yaml")?.content ?? "";
    expect(values).toContain("repository: registry.example.com/orders");
    expect(values).toContain('digest: "sha256:deadbeef"');
  });

  it("refuses unusable application names using the same rules as deploy generate", () => {
    const out = generateHelmChart({ ...FACTS, applicationName: "123" }, REQUEST);

    expect(out.files).toEqual([]);
    expect(out.problems).toEqual([
      expect.objectContaining({ code: "deploy.name-unusable", severity: "error" }),
    ]);
  });

  it("includes the SQLite PersistentVolumeClaim template and omits migration-job", () => {
    const out = generateHelmChart(SQLITE, { ...REQUEST, topology: "unified", maxReplicas: 1 });

    expect(out.problems).toEqual([]);
    expect(out.files.map(({ path }) => path)).toEqual([
      "Chart.yaml",
      "values.yaml",
      "templates/_helpers.tpl",
      "templates/database-volume-claim.yaml",
      "templates/all-deployment.yaml",
    ]);
  });

  it("renders valid Kubernetes manifests when default values are substituted back", () => {
    const out = generateHelmChart(FACTS, { ...REQUEST, topology: "unified" });
    const deployment =
      out.files.find((f) => f.path === "templates/all-deployment.yaml")?.content ?? "";
    const rendered = deployment
      .replaceAll(
        "{{ if .Values.image.digest }}{{ .Values.image.repository }}@{{ .Values.image.digest }}{{ else }}{{ .Values.image.repository }}:{{ .Values.image.tag }}{{ end }}",
        REQUEST.image,
      )
      .replace("{{ .Values.roles.all.minReplicas }}", String(REQUEST.minReplicas))
      .replace("{{ .Values.roles.all.maxReplicas }}", String(REQUEST.maxReplicas));
    const read = readDeployment([{ path: "all-deployment.yaml", text: rendered }]);

    expect(read.problems).toEqual([]);
    expect(checkDeployment(read.units, FACTS)).toEqual([]);
  });
});
