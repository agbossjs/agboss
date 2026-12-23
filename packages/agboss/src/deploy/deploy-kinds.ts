import { DeploySeverity } from "./deploy-model.js";
import { at, textAt, type Reading } from "./deploy-read.js";
import type { Parsed } from "./manifest-read.js";

/** Where the other kinds that run pods (a `DaemonSet`, a `CronJob`, a `Pod`, a KEDA `ScaledJob`, an operator's own) keep their containers. */
const POD_SPECS = [
  ["spec"],
  ["spec", "template", "spec"],
  ["spec", "jobTemplate", "spec", "template", "spec"],
  ["spec", "template", "spec", "template", "spec"],
  ["spec", "jobTargetRef", "template", "spec"],
] as const;

const runsPods = (document: Parsed): boolean =>
  POD_SPECS.some((path) => at(document, ...path, "containers") !== undefined);

/** Kinds that change other manifests before they reach the platform: what is applied is not what is written. */
const OVERRIDES: ReadonlyMap<string, string> = new Map([
  ["Kustomization", "kubectl kustomize <folder>"],
  ["Component", "kubectl kustomize <folder>"],
  ["HelmRelease", "helm template"],
  ["HelmChart", "helm template"],
  ["Application", "argocd app manifests"],
  ["ApplicationSet", "argocd app manifests"],
]);

/** Kinds that run no instance and change none: nothing a rule asks is in them. */
const INERT = new Set([
  "Certificate",
  "ClusterRole",
  "ClusterRoleBinding",
  "ClusterTriggerAuthentication",
  "ConfigMap",
  "CustomResourceDefinition",
  "EndpointSlice",
  "Endpoints",
  "ExternalSecret",
  "Gateway",
  "HTTPRoute",
  "Ingress",
  "IngressClass",
  "Job",
  "LimitRange",
  "List",
  "Namespace",
  "NetworkPolicy",
  "PersistentVolume",
  "PersistentVolumeClaim",
  "PodDisruptionBudget",
  "PodMonitor",
  "PriorityClass",
  "PrometheusRule",
  "ResourceQuota",
  "Role",
  "RoleBinding",
  "SealedSecret",
  "Secret",
  "SecretStore",
  "Service",
  "ServiceAccount",
  "ServiceMonitor",
  "StorageClass",
  "TriggerAuthentication",
]);

/**
 * Says of a document that is no workload and no autoscaler what was not checked: containers of a kind no rule is held to, a tool's
 * file that changes the others, or a kind that is not known. Only a kind known to be inert is passed over in silence.
 */
export function noteUnchecked(document: Parsed, name: string, reading: Reading): void {
  const kind = textAt(document, "kind");
  const unchecked = (message: string): void => {
    reading.note("deploy.workload-not-checked", DeploySeverity.Unverified, message);
  };
  if (kind === undefined) {
    unchecked(
      `a document of ${reading.file} has no kind and is no ECS task definition: what it changes is not known (a kustomization, a patch and a chart's values are rendered first)`,
    );
    return;
  }
  if (runsPods(document)) {
    unchecked(`${kind} ${name} runs containers and is not checked`);
    return;
  }
  const render = OVERRIDES.get(kind);
  if (render !== undefined)
    reading.note(
      "deploy.overrides-not-applied",
      DeploySeverity.Unverified,
      `${kind} ${name} changes other manifests (replicas, patches, values) before they are applied, and that is not done here: check what "${render}" prints`,
    );
  else if (!INERT.has(kind))
    unchecked(
      `${kind} ${name} is of a kind that is not known: whether it runs or changes a workload is not checked`,
    );
}
