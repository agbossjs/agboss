import {
  CLOUD_RUN_MAX_SHUTDOWN_SECONDS,
  DeployTarget,
  type DeployFacts,
  type DeployRole,
} from "./deploy-model.js";
import { writeCloudRun } from "./generate-cloud-run.js";
import { writeEcs } from "./generate-ecs.js";
import { kubernetesNameOf, writeKubernetes } from "./generate-kubernetes.js";
import {
  argsOf,
  rolesOf,
  type DeployRequest,
  type DeployWorkload,
  type GeneratedDeployment,
  type WorkloadWriter,
} from "./generate-types.js";

const WRITERS: Readonly<Record<DeployTarget, WorkloadWriter>> = {
  [DeployTarget.Kubernetes]: writeKubernetes,
  [DeployTarget.CloudRun]: writeCloudRun,
  [DeployTarget.Ecs]: writeEcs,
};

const workloadOf = (
  facts: DeployFacts,
  request: DeployRequest,
  role: DeployRole,
): DeployWorkload => ({
  role,
  name: `${kubernetesNameOf(facts.applicationName)}-${role}`,
  args: argsOf(role),
  minReplicas: request.minReplicas,
});

/** What generating for Cloud Run says when the application's `shutdownTimeout` does not fit its fixed grace. */
export const cloudRunClampWarning = (facts: DeployFacts): string | undefined =>
  facts.shutdownTimeoutMs > CLOUD_RUN_MAX_SHUTDOWN_SECONDS * 1000
    ? `shutdownTimeout is ${String(facts.shutdownTimeoutMs / 1000)} s and Cloud Run stops an instance 10 s after SIGTERM: the manifests are written for ${String(CLOUD_RUN_MAX_SHUTDOWN_SECONDS)} s. Lower executionLimits.shutdownTimeout to ${String(CLOUD_RUN_MAX_SHUTDOWN_SECONDS)} s (a profile can) — agboss deploy check fails [deploy.cloud-run-grace-exceeded] until it is.`
    : undefined;

/** The manifests of the workloads the request names, and what the generator had to say about them. */
export function generateDeployment(
  facts: DeployFacts,
  request: DeployRequest,
): GeneratedDeployment {
  const write = WRITERS[request.target];
  // a SQLite file is the instance's own: it migrates it as it opens it, no Job can reach it
  const roles: readonly DeployRole[] =
    facts.backend === "sqlite" ? rolesOf(request) : [...rolesOf(request), "migrate"];
  const warning =
    request.target === DeployTarget.CloudRun ? cloudRunClampWarning(facts) : undefined;
  return {
    files: roles.map((role) => write(facts, request, workloadOf(facts, request, role))),
    warnings: warning === undefined ? [] : [warning],
  };
}

/** The image a manifest names when `--image` does not: `<application>:<version>`, as a container registry spells it. */
export const defaultImageOf = (facts: DeployFacts): string =>
  `${kubernetesNameOf(facts.applicationName)}:${facts.applicationVersion.replaceAll(/[^A-Za-z0-9_.-]/g, "-")}`;
