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
    expect(chart).toBe(
      [
        "apiVersion: v2",
        "name: orders-app",
        'description: "Helm chart for Orders App"',
        "type: application",
        'version: "1.2.3+build"',
        'appVersion: "1.2.3+build"',
        "",
      ].join("\n"),
    );

    const values = first.files.find((f) => f.path === "values.yaml")?.content ?? "";
    expect(values).toContain('nameOverride: ""\n');
    expect(values).toContain('fullnameOverride: ""\n');
    expect(values).toContain("repository: orders\n");
    expect(values).toContain('tag: "1"\n');
    expect(values).not.toContain("digest:");
    expect(values).toContain("topology: split\n");
    expect(values).toContain("withApi: false\n");
    expect(values).toContain("keda:\n  enabled: false\n");
    expect(values).toContain("database:\n  backend: postgres\n");
  });

  it("writes _helpers.tpl, templated worker image/replicas, and Helm migration hooks", () => {
    const first = generateHelmChart(FACTS, REQUEST);
    const helpers = first.files.find((f) => f.path === "templates/_helpers.tpl")?.content ?? "";
    expect(helpers).toBe(
      [
        '{{- define "orders-app.name" -}}',
        '{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}',
        "{{- end }}",
        "",
        '{{- define "orders-app.fullname" -}}',
        "{{- if .Values.fullnameOverride }}",
        '{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}',
        "{{- else }}",
        '{{- include "orders-app.name" . | trunc 63 | trimSuffix "-" }}',
        "{{- end }}",
        "{{- end }}",
        "",
      ].join("\n"),
    );

    const worker =
      first.files.find((f) => f.path === "templates/worker-deployment.yaml")?.content ?? "";
    expect(worker).toContain(
      'image: "{{ if .Values.image.digest }}{{ .Values.image.repository }}@{{ .Values.image.digest }}{{ else }}{{ .Values.image.repository }}:{{ .Values.image.tag }}{{ end }}"',
    );
    expect(worker).toContain("replicas: {{ .Values.roles.worker.minReplicas }}");
    expect(worker).toContain('agboss.dev/max-replicas: "{{ .Values.roles.worker.maxReplicas }}"');

    const migration =
      first.files.find((f) => f.path === "templates/migration-job.yaml")?.content ?? "";
    expect(migration).toContain(
      [
        "  annotations:",
        '    "helm.sh/hook": pre-install,pre-upgrade',
        '    "helm.sh/hook-weight": "-5"',
        '    "helm.sh/hook-delete-policy": before-hook-creation',
        "  labels:",
      ].join("\n"),
    );
    expect(migration.match(/helm\.sh\/hook"/g)).toHaveLength(1);
  });

  it("handles registry ports, untagged images, withApi, keda, and unset database backend", () => {
    const withPort = generateHelmChart(
      { ...FACTS, backend: undefined, wakeQuery: undefined },
      {
        ...REQUEST,
        image: "localhost:5000/orders",
        withApi: true,
        keda: false,
        minReplicas: 10,
        maxReplicas: 20,
      },
    );
    const values = withPort.files.find((f) => f.path === "values.yaml")?.content ?? "";
    expect(values).toContain('repository: "localhost:5000/orders"\n');
    expect(values).toContain("tag: latest\n");
    expect(values).toContain("withApi: true\n");
    expect(values).toContain("keda:\n  enabled: false\n");
    expect(values).toContain("database:\n  backend: memory\n");
    const portWorker =
      withPort.files.find((f) => f.path === "templates/worker-deployment.yaml")?.content ?? "";
    expect(portWorker).toContain("replicas: {{ .Values.roles.worker.minReplicas }}");
    expect(portWorker).toContain(
      'agboss.dev/max-replicas: "{{ .Values.roles.worker.maxReplicas }}"',
    );

    const withKeda = generateHelmChart(
      { ...FACTS, wakeQuery: { scaler: "postgresql", query: "SELECT 1" } },
      {
        ...REQUEST,
        keda: true,
      },
    );
    const kedaValues = withKeda.files.find((f) => f.path === "values.yaml")?.content ?? "";
    expect(kedaValues).toContain("keda:\n  enabled: true\n");
  });

  it("handles bare image names and leading digests cleanly", () => {
    // bare image without slash or colon must keep full name and tag "latest" (kills colon >= slash)
    const bare = generateHelmChart(FACTS, { ...REQUEST, image: "orders" });
    const bareValues = bare.files.find((f) => f.path === "values.yaml")?.content ?? "";
    expect(bareValues).toContain("repository: orders\n");
    expect(bareValues).toContain("tag: latest\n");
    const bareWorker =
      bare.files.find((f) => f.path === "templates/worker-deployment.yaml")?.content ?? "";
    expect(bareWorker).toContain(
      'image: "{{ if .Values.image.digest }}{{ .Values.image.repository }}@{{ .Values.image.digest }}{{ else }}{{ .Values.image.repository }}:{{ .Values.image.tag }}{{ end }}"',
    );

    // digest at index 0 still splits cleanly (kills at > 0)
    const leadingDigest = generateHelmChart(FACTS, { ...REQUEST, image: "@sha256:abc" });
    const leadingValues = leadingDigest.files.find((f) => f.path === "values.yaml")?.content ?? "";
    expect(leadingValues).toContain('repository: ""\n');
    expect(leadingValues).toContain('digest: "sha256:abc"');
  });

  it("handles digest-pinned images cleanly in values.yaml", () => {
    const out = generateHelmChart(FACTS, {
      ...REQUEST,
      image: "registry.example.com/orders@sha256:deadbeef",
    });

    const values = out.files.find((f) => f.path === "values.yaml")?.content ?? "";
    expect(values).toContain("repository: registry.example.com/orders");
    expect(values).toContain('tag: ""\n');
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
