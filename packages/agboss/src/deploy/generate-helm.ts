import { DeployTarget, type DeployFacts } from "./deploy-model.js";
import { generateDeployment } from "./deploy-generator.js";
import { restingReplicasOf } from "./generate-keda.js";
import { kubernetesNameOf } from "./generate-kubernetes.js";
import {
  ROLLOUT_FILE,
  rolesOf,
  type DeployRequest,
  type GeneratedDeployment,
  type GeneratedFile,
} from "./generate-types.js";
import { yamlOf, type YamlValue } from "./yaml-emit.js";

/** Split an image reference (`repo:tag` or `repo@digest`) without guessing a default tag silently. */
function splitImage(image: string): {
  readonly repository: string;
  readonly tag: string;
  readonly digest?: string;
} {
  const at = image.indexOf("@");
  if (at >= 0) return { repository: image.slice(0, at), tag: "", digest: image.slice(at + 1) };
  const slash = image.lastIndexOf("/");
  const colon = image.lastIndexOf(":");
  if (colon > slash) return { repository: image.slice(0, colon), tag: image.slice(colon + 1) };
  return { repository: image, tag: "latest" };
}

const IMAGE_TEMPLATE =
  "{{ if .Values.image.digest }}{{ .Values.image.repository }}@{{ .Values.image.digest }}{{ else }}{{ .Values.image.repository }}:{{ .Values.image.tag }}{{ end }}";

const HELM_MIGRATION_ANNOTATIONS = [
  '    "helm.sh/hook": pre-install,pre-upgrade',
  '    "helm.sh/hook-weight": "-5"',
  '    "helm.sh/hook-delete-policy": before-hook-creation',
].join("\n");

/** Parameterize a Kubernetes manifest produced by `generateDeployment` for Helm rendering. */
function templateManifest(file: GeneratedFile, request: DeployRequest): GeneratedFile {
  const quotedImage = JSON.stringify(request.image);
  let content = file.content.replaceAll(`image: ${quotedImage}`, `image: "${IMAGE_TEMPLATE}"`);
  content = content.replaceAll(`image: ${request.image}`, `image: "${IMAGE_TEMPLATE}"`);
  const roleMatch = /^(all|ingress|api|worker)-deployment\.yaml$/.exec(file.path);
  if (roleMatch !== null) {
    // Stryker disable next-line StringLiteral: regex group 1 always matches for non-null roleMatch
    const role = roleMatch[1] ?? "all";
    content = content.replace(
      /^ {2}replicas: \d+$/m,
      `  replicas: {{ .Values.roles.${role}.minReplicas }}`,
    );
    content = content.replace(
      /^ {4}agboss\.dev\/max-replicas: "\d+"$/m,
      `    agboss.dev/max-replicas: "{{ .Values.roles.${role}.maxReplicas }}"`,
    );
  }
  if (file.path === "migration-job.yaml") {
    content = content.replace(
      /^( {2}labels:\n)/m,
      `  annotations:\n${HELM_MIGRATION_ANNOTATIONS}\n$1`,
    );
  }
  return { path: `templates/${file.path}`, content };
}

/** Helm chart `values.yaml` matching the generated templates' default values. */
function valuesFileOf(facts: DeployFacts, request: DeployRequest): GeneratedFile {
  const image = splitImage(request.image);
  const roles = Object.fromEntries(
    rolesOf(request).map((role) => [
      role,
      {
        minReplicas: restingReplicasOf(request, role),
        maxReplicas: request.maxReplicas,
      },
    ]),
  ) as Record<string, YamlValue>;
  const values: YamlValue = {
    nameOverride: "",
    fullnameOverride: "",
    image: {
      repository: image.repository,
      tag: image.tag,
      ...(image.digest === undefined ? {} : { digest: image.digest }),
    },
    topology: request.topology,
    withApi: request.withApi === true,
    keda: {
      enabled: request.keda === true,
    },
    roles,
    database: {
      backend: facts.backend ?? "memory",
    },
  };
  return { path: "values.yaml", content: yamlOf(values) };
}

/** Helm v2 `Chart.yaml` for the application. */
function chartFileOf(facts: DeployFacts): GeneratedFile {
  const name = kubernetesNameOf(facts.applicationName);
  const chart: YamlValue = {
    apiVersion: "v2",
    name,
    description: `Helm chart for ${facts.applicationName}`,
    type: "application",
    version: facts.applicationVersion,
    appVersion: facts.applicationVersion,
  };
  return { path: "Chart.yaml", content: yamlOf(chart) };
}

function helpersFileOf(facts: DeployFacts): GeneratedFile {
  const name = kubernetesNameOf(facts.applicationName);
  const content = [
    `{{- define "${name}.name" -}}`,
    `{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}`,
    "{{- end }}",
    "",
    `{{- define "${name}.fullname" -}}`,
    "{{- if .Values.fullnameOverride }}",
    '{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}',
    "{{- else }}",
    '{{- include "' + name + '.name" . | trunc 63 | trimSuffix "-" }}',
    "{{- end }}",
    "{{- end }}",
    "",
  ].join("\n");
  return { path: "templates/_helpers.tpl", content };
}

/**
 * Generates a deterministic Helm v2 chart offline from the same validated Kubernetes manifests
 * as `agboss deploy generate --target kubernetes`, with pre-install/pre-upgrade migration hooks.
 */
export function generateHelmChart(
  facts: DeployFacts,
  request: Omit<DeployRequest, "target">,
): GeneratedDeployment {
  const k8sRequest: DeployRequest = { ...request, target: DeployTarget.Kubernetes };
  const base = generateDeployment(facts, k8sRequest);
  if (base.problems.length > 0) return base;
  const manifests = base.files.filter((file) => file.path !== ROLLOUT_FILE);
  const rollout = base.files.filter((file) => file.path === ROLLOUT_FILE);
  const files: GeneratedFile[] = [
    chartFileOf(facts),
    valuesFileOf(facts, k8sRequest),
    helpersFileOf(facts),
    ...manifests.map((file) => templateManifest(file, k8sRequest)),
    ...rollout,
  ];
  return {
    files,
    warnings: base.warnings,
    problems: base.problems,
  };
}
