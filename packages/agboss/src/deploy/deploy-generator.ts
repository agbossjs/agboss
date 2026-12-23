import {
  DeploySeverity,
  DeployTarget,
  type DeployFacts,
  type DeployProblem,
  type DeployRole,
} from "./deploy-model.js";
import { cloudRunProblemOf, isOverCloudRun } from "./deploy-stop.js";
import { writeCloudRun } from "./generate-cloud-run.js";
import { writeEcs } from "./generate-ecs.js";
import {
  DATABASE_CLAIM_SIZE,
  databaseClaimNameOf,
  isSqlite,
  kubernetesNameOf,
  writeDatabaseClaim,
  writeKubernetes,
} from "./generate-kubernetes.js";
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

/** The longest name of an application that leaves room for the suffix of its workloads in a label's 63 characters. */
const MAX_NAME_LENGTH = 52;

/** Why no platform takes the application's name, once spelled as an object's: nothing is left of it, or it is too long. */
function nameProblems(facts: DeployFacts): readonly DeployProblem[] {
  const name = kubernetesNameOf(facts.applicationName);
  if (/^[a-z]/.test(name) && name.length <= MAX_NAME_LENGTH) return [];
  return [
    {
      code: "deploy.name-unusable",
      severity: DeploySeverity.Error,
      file: "",
      message: `the application is named "${facts.applicationName}", which as an object's name is "${name}": it needs a Latin letter first and ${String(MAX_NAME_LENGTH)} characters at most`,
    },
  ];
}

/** What the reader of the manifests has to know or to do before they are applied. */
function warningsOf(facts: DeployFacts, { target }: DeployRequest): readonly string[] {
  const claim = `the SQLite database is kept on the PersistentVolumeClaim ${databaseClaimNameOf(facts)} (${DATABASE_CLAIM_SIZE}, the cluster's default storage class): size it, back it up, and expect a pause at each update, which stops the one pod before it starts the next`;
  const settings =
    "the manifests hold no setting of the database and no key: give the containers their environment (a Secret) before you apply them";
  return [
    ...(target === DeployTarget.CloudRun && isOverCloudRun(facts)
      ? [
          `${cloudRunProblemOf(facts)}. Lower executionLimits.shutdownTimeout (a profile can) and drainTimeout — agboss deploy check fails [deploy.cloud-run-grace-exceeded] until they fit.`,
        ]
      : []),
    ...(isSqlite(facts) ? [claim] : [settings]),
  ];
}

/** The manifests of the workloads the request names, and what the generator had to say about them. */
export function generateDeployment(
  facts: DeployFacts,
  request: DeployRequest,
): GeneratedDeployment {
  const problems = nameProblems(facts);
  if (problems.length > 0) return { files: [], warnings: [], problems };
  const write = WRITERS[request.target];
  // a SQLite file is the instance's own: it migrates it as it opens it, no Job can reach it
  const roles: readonly DeployRole[] = isSqlite(facts)
    ? rolesOf(request)
    : [...rolesOf(request), "migrate"];
  const files = roles.map((role) => write(facts, request, workloadOf(facts, request, role)));
  const hasClaim = isSqlite(facts) && request.target === DeployTarget.Kubernetes;
  return {
    files: hasClaim ? [writeDatabaseClaim(facts), ...files] : files,
    warnings: warningsOf(facts, request),
    problems,
  };
}

/** The image a manifest names when `--image` does not: `<application>:<version>`, as a container registry spells it. */
export const defaultImageOf = (facts: DeployFacts): string =>
  `${kubernetesNameOf(facts.applicationName)}:${facts.applicationVersion.replaceAll(/[^A-Za-z0-9_.-]/g, "-")}`;
