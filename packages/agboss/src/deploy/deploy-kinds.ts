import { DeploySeverity, type DeployUnit } from "./deploy-model.js";
import { runOf } from "./deploy-command.js";
import { commandOf, repositoryOf } from "./deploy-containers.js";
import { at, Reading, textAt } from "./deploy-read.js";
import { isGivenRole } from "./deploy-role.js";
import { LEFT_OUT, ROLE_LABEL } from "./generate-types.js";
import type { Parsed } from "./manifest-read.js";

/** A document that is no workload the rules are held to: what it is, until the application's own workloads are known. */
export interface Beside {
  readonly document: Parsed;
  readonly kind: string;
  readonly name: string;
  readonly reading: Reading;
}

/** Tools' objects that change other manifests before they reach the platform: what is applied is not what is written. */
const OVERRIDES: ReadonlyMap<string, string> = new Map([
  ["Kustomization", "flux build kustomization"],
  ["HelmRelease", "helm template"],
  ["HelmChart", "helm template"],
  ["Application", "argocd app manifests"],
  ["ApplicationSet", "argocd app manifests"],
]);

/** Kinds that run no instance and change nothing a rule asks, though some name a workload. */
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
  // it sets the CPU and the memory a pod asks for, which no rule is about
  "VerticalPodAutoscaler",
]);

/** Every value in `value`, itself first. */
function* valuesIn(value: Parsed): Generator<Parsed> {
  yield value;
  if (typeof value === "object" && value !== null)
    for (const inner of Object.values(value)) yield* valuesIn(inner);
}

/** The containers a document holds, wherever its kind keeps them. */
export const containersIn = (document: Parsed): readonly Parsed[] =>
  [...valuesIn(document)].flatMap((value) =>
    ["containers", "containerDefinitions"].flatMap((field) => {
      const found = at(value, field);
      return Array.isArray(found) ? found : [];
    }),
  );

const WORKLOAD = /^(?:.*\/)?(?:Deployment|StatefulSet)$/;

/** The workloads a document of another kind names: `{ kind: Deployment, name }`, or a kind alone (`kinds: [Deployment]`), which is all of them. */
function targetsIn(document: Parsed): readonly (string | undefined)[] {
  return [...valuesIn(document)].flatMap((value) => {
    const kinds = at(value, "kinds");
    if (Array.isArray(kinds) && kinds.some((one) => typeof one === "string" && WORKLOAD.test(one)))
      return [undefined];
    return WORKLOAD.test(textAt(value, "kind") ?? "") ? [textAt(value, "name")] : [];
  });
}

/** Whether a container may be an instance of the application: its image is one of the application's or not said, it is given a role, or it migrates. */
const mayBeAnInstance = (one: Parsed, images: ReadonlySet<string>): boolean => {
  const image = repositoryOf(one);
  // read elsewhere, or by nobody: its problems are not said here
  const words = commandOf(one, new Reading(""));
  return (
    image === undefined ||
    images.has(image) ||
    isGivenRole(words) ||
    runOf(words).kind === "migration"
  );
};

/** What the documents that are no workload came to: those of others, and those of kinds nobody knows. */
export interface BesideFound {
  readonly foreign: readonly string[];
  readonly unknown: readonly string[];
}

const UNKNOWN: BesideFound = { foreign: [], unknown: [] };

/**
 * Says of a document that is no workload and no autoscaler what was not checked, when it could change the verdict: containers that may
 * be the application's, a tool's file that changes the others, or a kind that is not known and names one of the application's workloads.
 */
export function besideOf(
  { document, kind, name, reading }: Beside,
  ours: readonly DeployUnit[],
  others: ReadonlySet<string>,
): BesideFound {
  const label = `${kind}/${name}`;
  const unchecked = (message: string): BesideFound => {
    reading.note("deploy.workload-not-checked", DeploySeverity.Unverified, message);
    return UNKNOWN;
  };
  const images = new Set(ours.flatMap(({ image }) => image ?? []));
  const containers = containersIn(document);
  if (containers.length > 0)
    return containers.some((one) => mayBeAnInstance(one, images))
      ? unchecked(
          `${kind} ${name} runs containers that may be the application's and is not checked: run an instance in a Deployment, or label it ${ROLE_LABEL}: ${LEFT_OUT} if it is none`,
        )
      : { foreign: [label], unknown: [] };
  const render = OVERRIDES.get(kind);
  if (render !== undefined) {
    reading.note(
      "deploy.overrides-not-applied",
      DeploySeverity.Unverified,
      `${kind} ${name} changes other manifests (replicas, patches, values) before they are applied, and that is not done here: check what "${render}" prints`,
    );
    return UNKNOWN;
  }
  if (INERT.has(kind) || kind === "Job") return UNKNOWN;
  // one of another's workloads is that one's matter; one that is not here may be anything
  const target = targetsIn(document).find((one) => one === undefined || !others.has(one));
  if (!targetsIn(document).includes(target)) return { foreign: [], unknown: [label] };
  return unchecked(
    `${kind} ${name} is of a kind that is not known and names ${target ?? "workloads"}: whether it changes the replicas or the pods is not checked. Label it ${ROLE_LABEL}: ${LEFT_OUT} if it does not`,
  );
}

/** Says of a document with no kind that nobody can tell what it is. */
export function noteNoKind(reading: Reading): void {
  reading.note(
    "deploy.workload-not-checked",
    DeploySeverity.Unverified,
    `a document of ${reading.file} has no kind and is no ECS task definition: what it changes is not known. Check what the tool that reads it prints (a patch, a chart's values), or leave the file out`,
  );
}
